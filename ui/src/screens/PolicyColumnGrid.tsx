import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useVirtualizer, type Rect } from '@tanstack/react-virtual';
import {
  KeyRound,
  LinkHorizontal,
  LoaderCircle,
  Lock,
  MessageSquare,
  MessageSquareText,
  RotateCcw,
  Search,
  SlidersHorizontal,
  TriangleExclamationPoint,
} from 'lucide-react';
import type {
  ClassificationLabel,
  ColumnAction,
  ColumnFkInheritanceDto,
  PolicyColumnOrigin,
  PolicyColumnRule,
  PolicyEnvironment,
  SchemaChange,
  SecretRef,
  TransformPresetRecord,
} from '../api/types';
import { ActionGuardrailField } from '../components/ActionGuardrailField';
import { DetailPopover } from '../components/DetailPopover';
import {
  ActionButton,
  Checkbox,
  ClearableTextInput,
  FieldError,
  FormField,
  Select,
  SoftDisabledButton,
  TextArea,
  TextInput,
} from '../components/FormControls';
import { LiveStatusRegion, LoadingStatus } from '../components/LiveStatusRegion';
import type { PickerQueryStatus } from '../components/PickerQueryState';
import { QueryErrorBanner } from '../components/QueryErrorBanner';
import { SchemaDriftInlineBadge } from '../components/SchemaDriftInlineBadge';
import { ScrollableRegion } from '../components/ScrollableRegion';
import { SimilarColumnsPopover } from '../components/SimilarColumnsPopover';
import { ClassificationBadge } from '../components/StatusBadge';
import type { RowSimilarityInfo } from '../lib/columnSimilarity';
import type { ColumnKeyRole } from '../lib/fkInheritance';
import { trapTabFocus } from '../lib/focusTrap';
import {
  asLabel,
  DENIED_ACTION_FILTER,
  UNCLASSIFIED_FILTER,
  type ActionFilterValue,
  type AllowStateFilter,
  type ClassificationFilterValue,
} from '../lib/policyColumnRows';
import {
  formatLowerEnvBlockedHint,
  getLowerEnvForbiddenActionReason,
  getLowerEnvForbiddenActions,
  getLowerEnvRecommendedSafeAction,
  isLowerEnvActionForbiddenWithParams,
} from '../lib/lowerEnvGuardrails';
import {
  MAX_POLICY_COLUMN_COMMENT_LEN,
  normalizeColumnComment,
  POLICY_CLASSIFICATION_LABELS,
  POLICY_COLUMN_ACTIONS,
} from '../lib/policyJson';
import { formatClassificationLabel, formatColumnAction } from '../lib/presentation';
import {
  actionRequiresKeyName,
  actionSupportsKeyName,
  applyRuleActionChange,
  summarizeColumnParams,
} from '../lib/transformParams';
import { observeElementRectWithFallback } from '../lib/virtualizer';
import { restoreFocusOrFallback, useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { useDismissiblePopover } from '../lib/useDismissiblePopover';
import { useFocusHandoff, type FocusHandoff } from '../lib/useFocusHandoff';

function fkOverrideTargetKey(rowKey: string): string {
  return `fk-override:${rowKey}`;
}

function fkConflictOverrideTargetKey(rowKey: string): string {
  return `fk-conflict-override:${rowKey}`;
}

function fkRevertTargetKey(rowKey: string): string {
  return `fk-revert:${rowKey}`;
}

function fkConflictRevertTargetKey(rowKey: string): string {
  return `fk-conflict-revert:${rowKey}`;
}

function fkSelectTargetKey(rowKey: string): string {
  return `fk-select:${rowKey}`;
}

/**
 * Adapts `useFocusHandoff.register` callback refs to `RefObject<HTMLSelectElement | null>`
 * instances compatible with `ActionGuardrailField.selectRef`.
 */
function useSelectFocusRefRegistry(
  register: FocusHandoff['register'],
): (rowKey: string) => RefObject<HTMLSelectElement | null> {
  const selectRefsRef = useRef<Map<string, RefObject<HTMLSelectElement | null>>>(new Map());

  return useCallback(
    (rowKey: string): RefObject<HTMLSelectElement | null> => {
      let refObj = selectRefsRef.current.get(rowKey);
      if (!refObj) {
        let currentNode: HTMLSelectElement | null = null;
        const targetKey = fkSelectTargetKey(rowKey);
        refObj = {
          get current() {
            return currentNode;
          },
          set current(node: HTMLSelectElement | null) {
            currentNode = node;
            register(targetKey)(node);
            if (!node) {
              selectRefsRef.current.delete(rowKey);
            }
          },
        };
        selectRefsRef.current.set(rowKey, refObj);
      }
      return refObj;
    },
    [register],
  );
}

export function computePolicyColumnRowHeight(
  estimateRowHeight: number,
  environment: PolicyEnvironment,
  col: PolicyColumnRule | undefined,
  fkInheritance: ColumnFkInheritanceDto | undefined,
  hasOutputNameConflict = false,
): number {
  if (!col) return estimateRowHeight;
  const fkStatus = fkInheritance?.status;
  const hasFkBadge =
    fkStatus === 'inherited' || fkStatus === 'overridden' || fkStatus === 'conflict';
  const hasLowerEnvGuardrail =
    environment === 'lower-env' &&
    getLowerEnvForbiddenActions(environment, col.classification).length > 0;
  const effectiveAction =
    fkStatus === 'inherited' && fkInheritance ? fkInheritance.inherited_action : col.action;
  const isForbidden =
    hasLowerEnvGuardrail &&
    isLowerEnvActionForbiddenWithParams(
      environment,
      col.classification,
      effectiveAction,
      col.transform_params,
    );

  let base = estimateRowHeight;
  if (hasFkBadge) {
    if (isForbidden) base = Math.max(base, 96);
    else if (hasLowerEnvGuardrail) base = Math.max(base, 80);
    else base = Math.max(base, 72);
  } else if (hasLowerEnvGuardrail) {
    base = isForbidden ? Math.max(base, 84) : Math.max(base, 68);
  }
  const hasMissingRequiredKey =
    fkStatus !== 'inherited' && actionRequiresKeyName(col.action) && !col.key_name?.trim();
  return hasOutputNameConflict || hasMissingRequiredKey ? Math.max(base, 88) : base;
}

export function defaultColumnAction(
  label: ClassificationLabel | null,
  environment: PolicyEnvironment,
): ColumnAction {
  if (environment === 'lower-env') {
    if (label === 'phi.direct' || label === 'free_text_possible_phi') return 'redact';
    if (label === 'secret') return 'null';
  }
  return 'keep';
}

interface PolicyColumnFilterBarProps {
  leadingControls?: ReactNode;
  classificationFilter: ClassificationFilterValue;
  onChangeClassificationFilter: (next: ClassificationFilterValue) => void;
  allowStateFilter: AllowStateFilter;
  onChangeAllowStateFilter: (next: AllowStateFilter) => void;
  actionFilter: ActionFilterValue;
  onChangeActionFilter: (next: ActionFilterValue) => void;
  afterSelectsControls?: ReactNode;
  hasCommentOnly?: boolean;
  onChangeHasCommentOnly?: (next: boolean) => void;
  hasActiveFilters: boolean;
  onClearFilters: () => void;
  clearFocusReturnRef?: RefObject<HTMLElement | null>;
  onOpenKeys?: () => void;
}

export function PolicyColumnFilterBar({
  leadingControls,
  classificationFilter,
  onChangeClassificationFilter,
  allowStateFilter,
  onChangeAllowStateFilter,
  actionFilter,
  onChangeActionFilter,
  afterSelectsControls,
  hasCommentOnly = false,
  onChangeHasCommentOnly,
  hasActiveFilters,
  onClearFilters,
  clearFocusReturnRef,
  onOpenKeys,
}: PolicyColumnFilterBarProps) {
  const defaultClearFocusRef = useRef<HTMLSelectElement | null>(null);
  const armClearFocusRestore = useDismissFocusRestore({
    isVisible: hasActiveFilters,
    returnFocusRef: clearFocusReturnRef ?? defaultClearFocusRef,
  });

  const handleClearFilters = () => {
    armClearFocusRestore();
    onClearFilters();
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      {leadingControls}
      <Select
        ref={defaultClearFocusRef}
        aria-label="Filter by classification"
        value={classificationFilter}
        onChange={(e) => onChangeClassificationFilter(e.target.value as ClassificationFilterValue)}
        className="rounded-md px-2 py-1 text-xs"
      >
        <option value="">All classifications</option>
        <option value={UNCLASSIFIED_FILTER}>Unclassified</option>
        {POLICY_CLASSIFICATION_LABELS.map((l) => (
          <option key={l} value={l}>
            {formatClassificationLabel(l)}
          </option>
        ))}
      </Select>
      <Select
        aria-label="Filter by allow state"
        value={allowStateFilter}
        onChange={(e) => onChangeAllowStateFilter(e.target.value as AllowStateFilter)}
        className="rounded-md px-2 py-1 text-xs"
      >
        <option value="all">All states</option>
        <option value="allowed">Allowed</option>
        <option value="denied">Denied</option>
      </Select>
      <Select
        aria-label="Filter by action"
        value={actionFilter}
        onChange={(e) => onChangeActionFilter(e.target.value as ActionFilterValue)}
        className="rounded-md px-2 py-1 text-xs"
      >
        <option value="">All actions</option>
        <option value={DENIED_ACTION_FILTER}>Denied (excluded)</option>
        {POLICY_COLUMN_ACTIONS.map((a) => (
          <option key={a} value={a}>
            {a}
          </option>
        ))}
      </Select>
      {afterSelectsControls}
      {onChangeHasCommentOnly && (
        <label className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 cursor-pointer whitespace-nowrap">
          <Checkbox
            checked={hasCommentOnly}
            onChange={(e) => onChangeHasCommentOnly(e.target.checked)}
          />
          Has comment
        </label>
      )}
      {hasActiveFilters && (
        <button
          type="button"
          onClick={handleClearFilters}
          className="text-xs font-medium text-indigo-800 hover:underline px-1 py-1"
        >
          Clear filters
        </button>
      )}
      {onOpenKeys && (
        <button
          type="button"
          onClick={onOpenKeys}
          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-50 whitespace-nowrap"
        >
          <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
          Manage keys
        </button>
      )}
    </div>
  );
}

export interface PolicyColumnGridRow {
  rowKey: string;
  tableKey: string;
  name: string;
  ariaLabelName: string;
  catalogLabel: string | null;
  rule: PolicyColumnRule | undefined;
  drift?: SchemaChange;
  tableIncluded: boolean;
  tablePreserved?: boolean;
  selected: boolean;
  isPreviewing: boolean;
  isConfiguring: boolean;
  allowDisabledTitle?: string;
  similarity?: RowSimilarityInfo;
  fkInheritance?: ColumnFkInheritanceDto;
  policyInheritance?: PolicyColumnOrigin;
  keyRole?: ColumnKeyRole;
  outputNameConflict?: string;
}

interface PolicyColumnGridProps {
  scrollContainerTestId: string;
  scrollContainerAriaLabel: string;
  scrollContainerClassName: string;
  tableAriaLabelledBy: string;
  rowCount: number;
  estimateRowHeight: number;
  initialRect: Rect;
  overscan?: number;
  getRow: (index: number) => PolicyColumnGridRow | undefined;
  rowHeightDataKey?: unknown;
  getRowRule?: (index: number) => PolicyColumnRule | undefined;
  getRowFkInheritance?: (index: number) => ColumnFkInheritanceDto | undefined;
  getRowOutputNameConflict?: (index: number) => string | undefined;
  allVisibleSelected: boolean;
  someVisibleSelected: boolean;
  onToggleSelectAllVisible: () => void;
  editable: boolean;
  parametersDisabled?: boolean;
  environment: PolicyEnvironment;
  canPreview: boolean;
  presetsById: ReadonlyMap<string, TransformPresetRecord>;
  tableColumn?: { onSelectTable: (tableKey: string) => void };
  keyNameColumn?: {
    canReadKeys: boolean;
    tokenizationKeys: readonly SecretRef[];
    keysQueryStatus?: PickerQueryStatus;
  };
  onToggleSelectRow: (rowKey: string) => void;
  onSetColumn: (tableKey: string, columnName: string, next: PolicyColumnRule | null) => void;
  onPatchColumn: (tableKey: string, columnName: string, patch: Partial<PolicyColumnRule>) => void;
  onConfigureColumn?: (tableKey: string, columnName: string, trigger: HTMLButtonElement) => void;
  onPreviewColumn?: (tableKey: string, columnName: string, trigger: HTMLButtonElement) => void;
  onFilterSimilarColumns?: (similarity: RowSimilarityInfo) => void;
  onOverrideFkInheritance?: (
    tableKey: string,
    columnName: string,
    inheritance: ColumnFkInheritanceDto,
  ) => void;
  onRevertFkInheritance?: (tableKey: string, columnName: string) => void;
  showRuleSourceColumn?: boolean;
  showLockForChildrenToggle?: boolean;
  onRevertPolicyInheritance?: (
    tableKey: string,
    columnName: string,
    parentRule: PolicyColumnRule | null,
  ) => void;
  /**
   * Whether `PolicyColumnGrid` should announce FK Override/Revert transitions in its own
   * visually hidden `LiveStatusRegion`. Set to `false` when the parent screen already announces
   * those transitions in a persistent screen-level `LiveStatusRegion`. Defaults to `true`.
   */
  announceFkStatus?: boolean;
}

const GRID_LAYOUTS = {
  single: {
    preview: {
      minWidthClass: 'min-w-[1072px]',
      gridColsClass: 'grid-cols-[36px_48px_minmax(180px,1fr)_168px_48px_136px_220px_148px_64px]',
    },
    plain: {
      minWidthClass: 'min-w-[1008px]',
      gridColsClass: 'grid-cols-[36px_48px_minmax(180px,1fr)_168px_48px_136px_220px_148px]',
    },
  },
  singleWithSource: {
    preview: {
      minWidthClass: 'min-w-[1186px]',
      gridColsClass:
        'grid-cols-[36px_48px_minmax(130px,1fr)_168px_48px_136px_164px_220px_148px_64px]',
    },
    plain: {
      minWidthClass: 'min-w-[1122px]',
      gridColsClass: 'grid-cols-[36px_48px_minmax(130px,1fr)_168px_48px_136px_164px_220px_148px]',
    },
  },
  crossTable: {
    preview: {
      minWidthClass: 'min-w-[1284px]',
      gridColsClass:
        'grid-cols-[36px_48px_148px_minmax(180px,1fr)_156px_48px_128px_204px_128px_120px_64px]',
    },
    plain: {
      minWidthClass: 'min-w-[1220px]',
      gridColsClass:
        'grid-cols-[36px_48px_148px_minmax(180px,1fr)_156px_48px_128px_204px_128px_120px]',
    },
  },
  crossTableWithSource: {
    preview: {
      minWidthClass: 'min-w-[1384px]',
      gridColsClass:
        'grid-cols-[36px_48px_148px_minmax(116px,1fr)_156px_48px_128px_164px_204px_128px_120px_64px]',
    },
    plain: {
      minWidthClass: 'min-w-[1320px]',
      gridColsClass:
        'grid-cols-[36px_48px_148px_minmax(116px,1fr)_156px_48px_128px_164px_204px_128px_120px]',
    },
  },
} as const;

const OUTPUT_COLUMN_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_OUTPUT_COLUMN_NAME_LEN = 128;
const RESERVED_OUTPUT_COLUMN_PREFIX = '_unbak_';

function validateOutputColumnNameFormat(trimmed: string): string | undefined {
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_OUTPUT_COLUMN_NAME_LEN) {
    return `Must be at most ${MAX_OUTPUT_COLUMN_NAME_LEN} characters`;
  }
  if (!OUTPUT_COLUMN_NAME_REGEX.test(trimmed)) {
    return 'Use ASCII letters, digits, or _ (start with letter or _)';
  }
  if (trimmed.toLowerCase().startsWith(RESERVED_OUTPUT_COLUMN_PREFIX)) {
    return 'Cannot start with reserved prefix _unbak_';
  }
  return undefined;
}

interface OutputNameCellProps {
  tableKey: string;
  sourceName: string;
  ariaLabelName: string;
  outputName: string | null | undefined;
  allowed: boolean;
  editable: boolean;
  readOnlyDescribedBy?: string;
  conflictMessage?: string;
  onChangeOutputName: (nextOutputName: string | undefined) => void;
}

function OutputNameCell({
  tableKey,
  sourceName,
  ariaLabelName,
  outputName,
  allowed,
  editable,
  readOnlyDescribedBy,
  conflictMessage,
  onChangeOutputName,
}: OutputNameCellProps) {
  const errorId = useId();
  const normalizedProp = outputName?.trim() ?? '';
  const propValue = normalizedProp && normalizedProp !== sourceName ? normalizedProp : '';
  const [draft, setDraft] = useState(propValue);
  const [focused, setFocused] = useState(false);

  const displayedValue = focused ? draft : propValue;
  const trimmedDisplayed = displayedValue.trim();
  const isRenamed = trimmedDisplayed.length > 0 && trimmedDisplayed !== sourceName;
  const formatError = isRenamed ? validateOutputColumnNameFormat(trimmedDisplayed) : undefined;
  const errorMessage = formatError ?? conflictMessage;
  const describedBy =
    [errorMessage ? errorId : null, !editable ? readOnlyDescribedBy : null]
      .filter(Boolean)
      .join(' ') || undefined;

  if (!allowed) {
    return (
      <input
        type="text"
        disabled
        value={sourceName}
        aria-label={`Output name for ${ariaLabelName}`}
        className="w-full h-7 px-2 rounded-md border border-outline bg-slate-100 font-mono text-[11px] text-slate-400 cursor-not-allowed"
      />
    );
  }

  return (
    <div className="min-w-0 flex flex-col gap-0.5">
      <ClearableTextInput
        type="text"
        value={displayedValue}
        placeholder={sourceName}
        disabled={!editable}
        showClear={isRenamed}
        clearButtonSize="sm"
        clearLabel={`Reset output name for ${ariaLabelName}`}
        onClear={() => {
          setDraft('');
          onChangeOutputName(undefined);
        }}
        containerClassName="gap-1"
        aria-label={`Output name for ${ariaLabelName}`}
        aria-invalid={errorMessage ? true : undefined}
        aria-describedby={describedBy}
        onFocus={() => {
          setDraft(propValue);
          setFocused(true);
        }}
        onBlur={() => {
          setFocused(false);
          setDraft(propValue);
        }}
        onChange={(e) => {
          const raw = e.target.value;
          setDraft(raw);
          const trimmed = raw.trim();
          const next = !trimmed || trimmed === sourceName ? undefined : trimmed;
          onChangeOutputName(next);
        }}
        className={`h-7 rounded-md px-2 font-mono text-[11px] transition-colors ${
          errorMessage
            ? 'bg-rose-50/70! text-rose-950'
            : !editable
              ? 'bg-slate-50 text-slate-600 placeholder:text-slate-400 cursor-not-allowed'
              : isRenamed
                ? 'border-primary bg-indigo-50/40! text-slate-900 focus:border-primary'
                : 'focus:border-primary'
        }`}
      />
      <FieldError id={errorId} live="polite" compact>
        {errorMessage ? (
          <span data-testid={`output-name-conflict-${tableKey}-${sourceName}`}>{errorMessage}</span>
        ) : null}
      </FieldError>
    </div>
  );
}

interface ActiveCommentPopoverState {
  rowKey: string;
  tableKey: string;
  columnName: string;
  triggerEl: HTMLButtonElement;
  initialComment: string;
  editable: boolean;
  readOnlyReason?: string;
}

const COMMENT_POPOVER_VIEWPORT_MARGIN = 8;
const COMMENT_POPOVER_GAP = 6;

interface ColumnCommentPopoverProps {
  id: string;
  target: ActiveCommentPopoverState;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  onSave: (tableKey: string, columnName: string, nextComment: string | undefined) => void;
  onClose: (restoreFocus: boolean) => void;
}

function ColumnCommentPopover({
  id,
  target,
  scrollContainerRef,
  onSave,
  onClose,
}: ColumnCommentPopoverProps) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(target.triggerEl);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const [draft, setDraft] = useState(target.initialComment);
  const targetLabel = `${target.tableKey}.${target.columnName}`;

  useEffect(() => {
    triggerRef.current = target.triggerEl;
  }, [target.triggerEl]);

  const focusContainRefs = useMemo(() => [popoverRef, triggerRef], []);

  const handleDismiss = useCallback(() => {
    onClose(false);
  }, [onClose]);

  const handleOpenFocus = useCallback(() => {
    if (target.editable) {
      textareaRef.current?.focus();
    } else {
      closeBtnRef.current?.focus();
    }
  }, [target.editable]);

  useDismissiblePopover({
    open: true,
    onDismiss: handleDismiss,
    containerRef: popoverRef,
    triggerRef,
    focusContainRefs,
    onOpenFocus: handleOpenFocus,
  });

  useLayoutEffect(() => {
    const popoverEl = popoverRef.current;
    if (!popoverEl) return;
    const triggerRect = target.triggerEl.getBoundingClientRect();
    const popoverRect = popoverEl.getBoundingClientRect();
    const width = popoverRect.width > 0 ? popoverRect.width : 310;
    const height = popoverRect.height > 0 ? popoverRect.height : 176;

    const centeredLeft = triggerRect.left + triggerRect.width / 2 - width / 2;
    const maxLeft = Math.max(
      COMMENT_POPOVER_VIEWPORT_MARGIN,
      window.innerWidth - width - COMMENT_POPOVER_VIEWPORT_MARGIN,
    );
    const left = Math.min(Math.max(COMMENT_POPOVER_VIEWPORT_MARGIN, centeredLeft), maxLeft);

    const belowTop = triggerRect.bottom + COMMENT_POPOVER_GAP;
    const aboveTop = triggerRect.top - height - COMMENT_POPOVER_GAP;
    const fitsBelow = belowTop + height <= window.innerHeight - COMMENT_POPOVER_VIEWPORT_MARGIN;
    const top = fitsBelow
      ? belowTop
      : aboveTop >= COMMENT_POPOVER_VIEWPORT_MARGIN
        ? aboveTop
        : Math.max(
            COMMENT_POPOVER_VIEWPORT_MARGIN,
            window.innerHeight - height - COMMENT_POPOVER_VIEWPORT_MARGIN,
          );

    popoverEl.style.left = `${left}px`;
    popoverEl.style.top = `${top}px`;
  }, [target.triggerEl]);

  useEffect(() => {
    const handleTabKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      const popoverEl = popoverRef.current;
      if (!popoverEl) return;
      trapTabFocus(event, popoverEl);
    };

    const handleResize = () => onClose(false);

    const scrollEl = scrollContainerRef.current;
    const initialScrollTop = scrollEl?.scrollTop ?? 0;
    const initialScrollLeft = scrollEl?.scrollLeft ?? 0;
    const handleScroll = () => {
      if (
        scrollEl &&
        scrollEl.scrollTop === initialScrollTop &&
        scrollEl.scrollLeft === initialScrollLeft
      ) {
        return;
      }
      onClose(false);
    };

    document.addEventListener('keydown', handleTabKeyDown);
    window.addEventListener('resize', handleResize, { passive: true });
    scrollEl?.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      document.removeEventListener('keydown', handleTabKeyDown);
      window.removeEventListener('resize', handleResize);
      scrollEl?.removeEventListener('scroll', handleScroll);
    };
  }, [onClose, scrollContainerRef]);

  const handleSave = () => {
    onSave(target.tableKey, target.columnName, normalizeColumnComment(draft));
    onClose(true);
  };

  const handleClear = () => {
    onSave(target.tableKey, target.columnName, undefined);
    onClose(true);
  };

  return createPortal(
    <div
      id={id}
      ref={popoverRef}
      role="dialog"
      aria-label={`Column comment for ${targetLabel}`}
      data-testid="column-comment-popover"
      className="fixed z-50 w-[310px] max-w-[calc(100vw-16px)] rounded-xl border border-slate-200 bg-white p-3 text-left shadow-lg"
    >
      <div className="mb-2 flex items-center justify-between gap-2 text-xs font-semibold text-slate-800">
        <span className="truncate">
          Column comment · <span className="font-mono text-indigo-800">{targetLabel}</span>
        </span>
        {!target.editable && (
          <span className="shrink-0 rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
            Read-only
          </span>
        )}
      </div>

      {target.editable ? (
        <>
          <FormField
            hint="Shown in version diff and privacy report exports"
            hintTrailing={`${Array.from(draft).length}/${MAX_POLICY_COLUMN_COMMENT_LEN}`}
            hintContainerClassName="mb-2.5"
          >
            {(controlProps) => (
              <TextArea
                {...controlProps}
                ref={textareaRef}
                aria-label={`Comment for ${targetLabel}`}
                rows={3}
                maxLength={MAX_POLICY_COLUMN_COMMENT_LEN}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="Document why this column is allowed or masked…"
                className="w-full resize-none rounded-lg px-2.5 py-2 text-xs leading-relaxed"
              />
            )}
          </FormField>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={handleClear}
              className="rounded-md px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 transition-colors"
            >
              Clear
            </button>
            <ActionButton tone="primary" size="sm" onClick={handleSave}>
              Save
            </ActionButton>
          </div>
        </>
      ) : (
        <>
          <div
            data-testid="column-comment-readonly"
            className="min-h-[4.5rem] rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs leading-relaxed text-slate-800 whitespace-pre-wrap wrap-break-word"
          >
            {target.initialComment ? (
              target.initialComment
            ) : (
              <span className="text-slate-600 italic">No comment recorded for this column.</span>
            )}
          </div>
          <p className="mt-1.5 mb-2.5 text-[11px] text-slate-600">
            {target.readOnlyReason ??
              'Policy version is read-only. Shown in version diff and privacy report exports.'}
          </p>
          <div className="flex items-center justify-end">
            <button
              ref={closeBtnRef}
              type="button"
              onClick={() => onClose(true)}
              className="rounded-md border border-outline bg-white px-3 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors"
            >
              Close
            </button>
          </div>
        </>
      )}
    </div>,
    document.body,
  );
}

export function PolicyColumnGrid({
  scrollContainerTestId,
  scrollContainerAriaLabel,
  scrollContainerClassName,
  tableAriaLabelledBy,
  rowCount,
  estimateRowHeight,
  initialRect,
  overscan = 8,
  getRow,
  rowHeightDataKey,
  getRowRule,
  getRowFkInheritance,
  getRowOutputNameConflict,
  allVisibleSelected,
  someVisibleSelected,
  onToggleSelectAllVisible,
  editable,
  parametersDisabled = false,
  environment,
  canPreview,
  presetsById,
  tableColumn,
  keyNameColumn,
  onToggleSelectRow,
  onSetColumn,
  onPatchColumn,
  onConfigureColumn,
  onPreviewColumn,
  onFilterSimilarColumns,
  onOverrideFkInheritance,
  onRevertFkInheritance,
  showRuleSourceColumn = false,
  showLockForChildrenToggle = false,
  onRevertPolicyInheritance,
  announceFkStatus = true,
}: PolicyColumnGridProps) {
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [fkStatusMessage, setFkStatusMessage] = useState<string | null>(null);
  const fkFocusHandoff = useFocusHandoff([rowHeightDataKey ?? getRow, rowCount]);
  const getActionSelectRef = useSelectFocusRefRegistry(fkFocusHandoff.register);
  const [activeCommentTarget, setActiveCommentTarget] = useState<ActiveCommentPopoverState | null>(
    null,
  );
  const commentPopoverId = useId();
  const gridDisabledReasonId = useId();
  const readOnlyReasonId = `${gridDisabledReasonId}-readonly`;
  const activeCommentTargetRef = useRef<ActiveCommentPopoverState | null>(null);
  const pendingCommentFocusRestoreRef = useRef<HTMLButtonElement | null | undefined>(undefined);

  useEffect(() => {
    activeCommentTargetRef.current = activeCommentTarget;
  }, [activeCommentTarget]);

  useEffect(() => {
    if (activeCommentTarget !== null || pendingCommentFocusRestoreRef.current === undefined) {
      return;
    }
    const triggerEl = pendingCommentFocusRestoreRef.current;
    pendingCommentFocusRestoreRef.current = undefined;
    restoreFocusOrFallback(triggerEl ? { current: triggerEl } : undefined);
  }, [activeCommentTarget]);

  const closeCommentPopover = useCallback((restoreFocus: boolean) => {
    if (restoreFocus) {
      pendingCommentFocusRestoreRef.current = activeCommentTargetRef.current?.triggerEl ?? null;
    } else {
      pendingCommentFocusRestoreRef.current = undefined;
    }
    setActiveCommentTarget(null);
  }, []);

  const handleSaveComment = useCallback(
    (tKey: string, columnName: string, nextComment: string | undefined) => {
      onPatchColumn(tKey, columnName, { comment: nextComment });
    },
    [onPatchColumn],
  );

  const rowHeightDependency =
    rowHeightDataKey !== undefined ? rowHeightDataKey : (getRowRule ?? getRow);
  const rowHeightConflictDependency =
    rowHeightDataKey !== undefined ? rowHeightDataKey : getRowOutputNameConflict;
  const hasExternalConflictAccessor = Boolean(getRowOutputNameConflict);

  const { visibleDuplicateOutputNames, rowKeys } = useMemo(() => {
    const counts = new Map<string, number>();
    const rowResolved = new Map<string, string>();
    const keys: Array<string | number> = new Array<string | number>(rowCount);
    for (let i = 0; i < rowCount; i += 1) {
      const row = getRow(i);
      if (!row) {
        keys[i] = i;
        continue;
      }
      keys[i] = row.rowKey;
      if (!row.rule || row.rule.action === 'drop') continue;
      const trimmed = row.rule.output_name?.trim();
      const resolved = trimmed && trimmed.length > 0 ? trimmed : row.name;
      const key = `${row.tableKey}\0${resolved.toLowerCase()}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      rowResolved.set(row.rowKey, resolved);
    }
    const conflicts = new Map<string, string>();
    for (let i = 0; i < rowCount; i += 1) {
      const row = getRow(i);
      if (!row) continue;
      const resolved = rowResolved.get(row.rowKey);
      if (!resolved) continue;
      if ((counts.get(`${row.tableKey}\0${resolved.toLowerCase()}`) ?? 0) > 1) {
        conflicts.set(row.rowKey, `Duplicate output name "${resolved}"`);
      }
    }
    return { visibleDuplicateOutputNames: conflicts, rowKeys: keys };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally keyed on rowHeightDependency so unrelated parent renders with fresh inline getRow closures do not rescan all rows.
  }, [hasExternalConflictAccessor, rowCount, rowHeightDependency]);

  const { estimatedRowHeights, rowHeightSignature } = useMemo(() => {
    const baseSignature = `${environment}:${estimateRowHeight}:${rowCount}`;
    const heights: number[] = new Array<number>(rowCount).fill(estimateRowHeight);
    const parts: string[] = [];
    for (let i = 0; i < rowCount; i += 1) {
      const row = getRowRule ? undefined : getRow(i);
      const col = getRowRule ? getRowRule(i) : row?.rule;
      if (!col) continue;
      const fkInheritance = getRowFkInheritance ? getRowFkInheritance(i) : row?.fkInheritance;
      const fkStatus = fkInheritance?.status;
      const trimmedOutputName = col.output_name?.trim();
      const hasFormatError = Boolean(
        col.action !== 'drop' &&
        trimmedOutputName &&
        trimmedOutputName !== col.column &&
        validateOutputColumnNameFormat(trimmedOutputName),
      );
      let hasConflict = hasFormatError;
      if (!hasConflict) {
        if (getRowOutputNameConflict) {
          hasConflict = Boolean(getRowOutputNameConflict(i) || row?.outputNameConflict);
        } else {
          const fallbackRow = row ?? getRow(i);
          hasConflict = Boolean(
            fallbackRow?.outputNameConflict ||
            (fallbackRow && visibleDuplicateOutputNames.has(fallbackRow.rowKey)),
          );
        }
      }
      const height = computePolicyColumnRowHeight(
        estimateRowHeight,
        environment,
        col,
        fkInheritance,
        hasConflict,
      );
      heights[i] = height;
      if (fkStatus || hasConflict || height !== estimateRowHeight) {
        parts.push(`${i}:${fkStatus ?? ''}:${hasConflict ? '1' : '0'}:${height}`);
      }
    }
    return {
      estimatedRowHeights: heights,
      rowHeightSignature: `${baseSignature}:${parts.join(',')}`,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally keyed on rowHeightDataKey when provided so unrelated parent renders with fresh inline getRow/getRowRule/getRowOutputNameConflict closures do not rescan all rows.
  }, [
    environment,
    estimateRowHeight,
    rowCount,
    rowHeightDependency,
    rowHeightConflictDependency,
    visibleDuplicateOutputNames,
  ]);

  const getRowHeight = useCallback(
    (index: number): number => estimatedRowHeights[index] ?? estimateRowHeight,
    [estimatedRowHeights, estimateRowHeight],
  );

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: getRowHeight,
    overscan,
    initialRect,
    getItemKey: (index) => rowKeys[index] ?? index,
    measureElement: (element) => {
      const height = element.getBoundingClientRect().height;
      if (height > 0) return height;
      const rawIndex = element.getAttribute('data-index');
      const index = rawIndex !== null ? Number(rawIndex) : Number.NaN;
      return Number.isInteger(index) ? getRowHeight(index) : estimateRowHeight;
    },
    observeElementRect: observeElementRectWithFallback,
  });

  useEffect(() => {
    rowVirtualizer.measure();
    const container = scrollContainerRef.current;
    if (!container) return;
    for (const el of container.querySelectorAll<HTMLElement>('[role="row"][data-index]')) {
      rowVirtualizer.measureElement(el);
    }
  }, [rowVirtualizer, rowHeightSignature]);

  const virtualRows = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();

  const hasTableColumn = Boolean(tableColumn);
  const hasKeyNameColumn = Boolean(keyNameColumn);
  const layoutGroup =
    hasTableColumn || hasKeyNameColumn
      ? showRuleSourceColumn
        ? GRID_LAYOUTS.crossTableWithSource
        : GRID_LAYOUTS.crossTable
      : showRuleSourceColumn
        ? GRID_LAYOUTS.singleWithSource
        : GRID_LAYOUTS.single;
  const { minWidthClass, gridColsClass } = canPreview ? layoutGroup.preview : layoutGroup.plain;

  const tableColIndex = 3;
  const columnColIndex = hasTableColumn ? 4 : 3;
  const outputNameColIndex = columnColIndex + 1;
  const notesColIndex = outputNameColIndex + 1;
  const classificationColIndex = notesColIndex + 1;
  const ruleSourceColIndex = classificationColIndex + 1;
  const actionColIndex = showRuleSourceColumn ? ruleSourceColIndex + 1 : classificationColIndex + 1;
  const keyNameColIndex = actionColIndex + 1;
  const parametersColIndex = hasKeyNameColumn ? keyNameColIndex + 1 : actionColIndex + 1;
  const previewColIndex = parametersColIndex + 1;
  const colCount = canPreview ? previewColIndex : parametersColIndex;

  const keysQueryStatus = keyNameColumn?.canReadKeys ? keyNameColumn.keysQueryStatus : undefined;
  const keysLoading = Boolean(keysQueryStatus?.isLoading);
  const keysError = keysQueryStatus?.error;

  return (
    <>
      <LoadingStatus
        active={Boolean(keysLoading)}
        testId={keysLoading ? 'policy-column-grid-keys-loading' : undefined}
        className="border-b border-slate-200 bg-slate-50 px-4 py-2 text-xs text-slate-700 flex items-center gap-2"
      >
        <LoaderCircle
          className="h-3.5 w-3.5 animate-spin shrink-0 text-slate-600"
          aria-hidden="true"
        />
        <span>Loading tokenization keys…</span>
      </LoadingStatus>
      {!keysLoading && Boolean(keysError) && (
        <QueryErrorBanner
          tone="warning"
          compact
          error={keysError}
          title="Could not load tokenization keys"
          fallback="Enter key names manually or retry."
          onRetry={keysQueryStatus?.onRetry}
          isRetrying={Boolean(keysQueryStatus?.isFetching)}
          returnFocusRef={scrollContainerRef}
          testId="policy-column-grid-keys-error"
          className="rounded-none border-x-0 border-t-0 px-4 py-2"
        />
      )}
      <ScrollableRegion
        ref={scrollContainerRef}
        axis="both"
        data-testid={scrollContainerTestId}
        ariaLabel={scrollContainerAriaLabel}
        className={scrollContainerClassName}
      >
        <div
          role="table"
          aria-labelledby={tableAriaLabelledBy}
          aria-rowcount={rowCount > 0 ? rowCount + 1 : 2}
          aria-colcount={colCount}
          className={`${minWidthClass} text-left text-xs`}
        >
          <div role="rowgroup" className="sticky top-0 z-10">
            <div
              role="row"
              aria-rowindex={1}
              className={`grid ${gridColsClass} items-center border-b border-slate-200 bg-slate-50 px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-slate-500`}
            >
              <div role="columnheader" aria-colindex={1}>
                <Checkbox
                  ref={(el) => {
                    if (el) el.indeterminate = someVisibleSelected;
                  }}
                  aria-label="Select all visible columns"
                  checked={allVisibleSelected}
                  disabled={rowCount === 0}
                  onChange={onToggleSelectAllVisible}
                />
              </div>
              <div role="columnheader" aria-colindex={2}>
                Allow
              </div>
              {hasTableColumn && (
                <div role="columnheader" aria-colindex={tableColIndex}>
                  Table
                </div>
              )}
              <div role="columnheader" aria-colindex={columnColIndex}>
                Column
              </div>
              <div role="columnheader" aria-colindex={outputNameColIndex}>
                Output name
              </div>
              <div role="columnheader" aria-colindex={notesColIndex} className="text-center">
                Notes
              </div>
              <div role="columnheader" aria-colindex={classificationColIndex}>
                Classification
              </div>
              {showRuleSourceColumn && (
                <div role="columnheader" aria-colindex={ruleSourceColIndex}>
                  Rule source
                </div>
              )}
              <div role="columnheader" aria-colindex={actionColIndex}>
                Action
              </div>
              {hasKeyNameColumn && (
                <div role="columnheader" aria-colindex={keyNameColIndex}>
                  Key name
                </div>
              )}
              <div role="columnheader" aria-colindex={parametersColIndex}>
                Parameters
              </div>
              {canPreview && (
                <div role="columnheader" aria-colindex={previewColIndex} className="text-center">
                  Preview
                </div>
              )}
            </div>
          </div>

          {rowCount === 0 ? (
            <div role="rowgroup">
              <div role="row" aria-rowindex={2}>
                <div
                  role="cell"
                  aria-colindex={1}
                  aria-colspan={colCount}
                  className="px-4 py-8 text-xs text-slate-500"
                >
                  No columns match the current filter.
                </div>
              </div>
            </div>
          ) : (
            <div role="rowgroup" style={{ height: `${totalHeight}px`, position: 'relative' }}>
              {virtualRows.map((virtualRow) => {
                const row = getRow(virtualRow.index);
                if (!row) return null;
                const {
                  rowKey,
                  tableKey: tKey,
                  name,
                  ariaLabelName,
                  catalogLabel,
                  rule: col,
                  drift,
                  tableIncluded,
                  tablePreserved,
                  selected,
                  isPreviewing,
                  isConfiguring,
                  allowDisabledTitle,
                  similarity,
                  fkInheritance,
                  policyInheritance,
                  keyRole,
                  outputNameConflict,
                } = row;
                const resolvedOutputNameConflict =
                  outputNameConflict ??
                  (getRowOutputNameConflict
                    ? getRowOutputNameConflict(virtualRow.index)
                    : visibleDuplicateOutputNames.get(rowKey));
                const isRowPreserved = Boolean(tablePreserved);
                const isParentLocked = policyInheritance?.origin === 'locked_by_parent';
                const isFkInherited = Boolean(col && fkInheritance?.status === 'inherited');
                const isFkOverridden = Boolean(col && fkInheritance?.status === 'overridden');
                const isFkConflict = Boolean(col && fkInheritance?.status === 'conflict');
                const rowEditable = editable && !isRowPreserved && !isParentLocked;
                const rowParametersDisabled =
                  parametersDisabled || isRowPreserved || isFkInherited || isParentLocked;
                const preservedControlTitle = isRowPreserved
                  ? `${tKey} is in Preserve destination mode. Saved column rules are read-only until you switch table mode.`
                  : isParentLocked
                    ? 'Locked by parent policy — mandatory parent rule cannot be overridden or removed.'
                    : undefined;
                const rowReasonBaseId = `${gridDisabledReasonId}-row-${virtualRow.index}`;
                const parentLockSelectReason = isParentLocked
                  ? 'Locked by parent policy — mandatory parent rule cannot be selected for bulk edits.'
                  : undefined;
                const parentLockSelectReasonId = parentLockSelectReason
                  ? `${rowReasonBaseId}-select-lock`
                  : undefined;
                const rowControlDisabledReasonId =
                  !rowEditable && preservedControlTitle
                    ? `${rowReasonBaseId}-control-disabled`
                    : undefined;
                const allowDisabledReason = allowDisabledTitle ?? preservedControlTitle;
                const allowDisabledReasonId =
                  (!rowEditable || !tableIncluded) && allowDisabledReason
                    ? allowDisabledReason === preservedControlTitle && rowControlDisabledReasonId
                      ? rowControlDisabledReasonId
                      : `${rowReasonBaseId}-allow-disabled`
                    : undefined;
                const outputReadOnlyDescribedBy = !rowEditable
                  ? (rowControlDisabledReasonId ?? readOnlyReasonId)
                  : undefined;
                const badgePopoverResetKey = `${rowKey}:${rowCount}:${isRowPreserved ? 'p' : 'e'}:${fkInheritance?.status ?? 'none'}:${col?.action ?? 'denied'}`;
                const forbiddenActions = col
                  ? getLowerEnvForbiddenActions(environment, col.classification)
                  : [];
                const forbiddenSet = new Set<ColumnAction>(forbiddenActions);
                const effectiveActionForGuardrail =
                  isFkInherited && fkInheritance ? fkInheritance.inherited_action : col?.action;
                const isCurrentActionForbidden = Boolean(
                  col &&
                  effectiveActionForGuardrail &&
                  isLowerEnvActionForbiddenWithParams(
                    environment,
                    col.classification,
                    effectiveActionForGuardrail,
                    col.transform_params,
                  ),
                );
                const safeReplacementAction = col
                  ? getLowerEnvRecommendedSafeAction(col.classification)
                  : 'tokenize';
                const blockedHint = formatLowerEnvBlockedHint(forbiddenActions);
                const forbiddenReason =
                  col && isCurrentActionForbidden
                    ? getLowerEnvForbiddenActionReason(col.action, col.classification)
                    : null;
                const hasColumnBadges = Boolean(
                  keyRole?.isPrimaryKey ||
                  keyRole?.isVirtualFk ||
                  keyRole?.isPhysicalFk ||
                  (similarity && similarity.similarColumns.length > 0) ||
                  drift,
                );
                return (
                  <div
                    key={rowKey}
                    ref={rowVirtualizer.measureElement}
                    role="row"
                    aria-rowindex={virtualRow.index + 2}
                    data-index={virtualRow.index}
                    data-lower-env-forbidden={isCurrentActionForbidden ? 'true' : undefined}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      minHeight: `${getRowHeight(virtualRow.index)}px`,
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                    className={`grid ${gridColsClass} items-center border-b border-slate-100 px-3 py-1.5 ${
                      isCurrentActionForbidden
                        ? 'bg-rose-50/80 hover:bg-rose-50'
                        : selected || isPreviewing || isConfiguring
                          ? 'bg-indigo-50/70'
                          : isRowPreserved
                            ? 'bg-slate-50/70 hover:bg-slate-100/70'
                            : 'hover:bg-slate-50/90'
                    }`}
                  >
                    <div role="cell" aria-colindex={1}>
                      <Checkbox
                        aria-label={`Select column ${ariaLabelName}`}
                        checked={selected && !isParentLocked}
                        disabled={isParentLocked}
                        aria-describedby={parentLockSelectReasonId}
                        onChange={() => {
                          if (!isParentLocked) onToggleSelectRow(rowKey);
                        }}
                      />
                      {parentLockSelectReason && parentLockSelectReasonId && (
                        <span id={parentLockSelectReasonId} className="sr-only">
                          {parentLockSelectReason}
                        </span>
                      )}
                    </div>
                    <div role="cell" aria-colindex={2}>
                      <Checkbox
                        aria-label={`Allow column ${ariaLabelName}`}
                        checked={Boolean(col)}
                        disabled={!rowEditable || !tableIncluded}
                        aria-describedby={allowDisabledReasonId}
                        onChange={(e) => {
                          const label = asLabel(catalogLabel);
                          onSetColumn(
                            tKey,
                            name,
                            e.target.checked
                              ? {
                                  column: name,
                                  action: defaultColumnAction(label, environment),
                                  classification: label,
                                }
                              : null,
                          );
                        }}
                      />
                      {rowControlDisabledReasonId && preservedControlTitle && (
                        <span id={rowControlDisabledReasonId} className="sr-only">
                          {preservedControlTitle}
                        </span>
                      )}
                      {allowDisabledReasonId &&
                        allowDisabledReasonId !== rowControlDisabledReasonId &&
                        allowDisabledReason && (
                          <span id={allowDisabledReasonId} className="sr-only">
                            {allowDisabledReason}
                          </span>
                        )}
                    </div>
                    {tableColumn && (
                      <div
                        role="cell"
                        aria-colindex={tableColIndex}
                        className="pr-2 min-w-0 flex items-center gap-1"
                      >
                        <button
                          type="button"
                          onClick={() => tableColumn.onSelectTable(tKey)}
                          title={`Open ${tKey} table rules`}
                          className={`truncate font-mono text-[11px] font-medium hover:underline cursor-pointer ${
                            isRowPreserved ? 'text-slate-600' : 'text-indigo-800'
                          }`}
                        >
                          {tKey}
                        </button>
                        {isRowPreserved && preservedControlTitle && (
                          <DetailPopover
                            heading="Preserve destination mode"
                            content={preservedControlTitle}
                            ariaLabel={`Preserved mode details for ${ariaLabelName}`}
                            scrollContainerRef={scrollContainerRef}
                            resetKey={badgePopoverResetKey}
                            triggerClassName="inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center gap-0.5 rounded-full border border-sky-600 bg-sky-100 px-1.5 py-0.5 text-[10px] font-semibold text-sky-900 hover:bg-sky-200 cursor-pointer"
                          >
                            <Lock className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                            <span>Preserved</span>{' '}
                            <span className="sr-only">details for {ariaLabelName}</span>
                          </DetailPopover>
                        )}
                        {!tableIncluded &&
                          (allowDisabledTitle ? (
                            <DetailPopover
                              heading="Excluded table"
                              content={allowDisabledTitle}
                              ariaLabel={`Excluded table details for ${ariaLabelName}`}
                              scrollContainerRef={scrollContainerRef}
                              resetKey={badgePopoverResetKey}
                              triggerClassName="inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center rounded bg-slate-100 px-1 py-0.5 text-[10px] font-medium text-slate-600 hover:bg-slate-200 cursor-pointer"
                            >
                              <span>excl</span>{' '}
                              <span className="sr-only">details for {ariaLabelName}</span>
                            </DetailPopover>
                          ) : (
                            <span className="shrink-0 rounded bg-slate-100 px-1 py-0.5 text-[10px] font-medium text-slate-600">
                              excl
                            </span>
                          ))}
                      </div>
                    )}
                    <div
                      role="cell"
                      aria-colindex={columnColIndex}
                      className={`pr-2 min-w-0 flex flex-col justify-center gap-1 ${
                        isPreviewing || isConfiguring
                          ? 'font-semibold text-indigo-900'
                          : isRowPreserved
                            ? 'text-slate-600'
                            : ''
                      }`}
                    >
                      <span className="min-w-0 max-w-full font-mono wrap-break-word" title={name}>
                        {name}
                      </span>
                      {hasColumnBadges && (
                        <div className="flex flex-wrap items-center gap-1">
                          {keyRole?.isPrimaryKey && (
                            <DetailPopover
                              heading="Primary key"
                              content="Primary key column"
                              ariaLabel={`Primary key details for ${ariaLabelName}`}
                              scrollContainerRef={scrollContainerRef}
                              resetKey={badgePopoverResetKey}
                              triggerClassName="inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center rounded border border-indigo-600 bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-indigo-800 hover:bg-indigo-100 cursor-pointer"
                            >
                              PK <span className="sr-only">details for {ariaLabelName}</span>
                            </DetailPopover>
                          )}
                          {keyRole?.isVirtualFk ? (
                            <DetailPopover
                              heading="Virtual foreign key"
                              content={
                                keyRole.virtualFkName
                                  ? `Virtual foreign key (${keyRole.virtualFkName})`
                                  : 'Virtual foreign key column'
                              }
                              ariaLabel={`Virtual foreign key details for ${ariaLabelName}`}
                              contentMonospace={Boolean(keyRole.virtualFkName)}
                              scrollContainerRef={scrollContainerRef}
                              resetKey={badgePopoverResetKey}
                              triggerClassName="inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center rounded border border-emerald-600 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-emerald-800 hover:bg-emerald-100 cursor-pointer"
                            >
                              Virtual FK{' '}
                              <span className="sr-only">details for {ariaLabelName}</span>
                            </DetailPopover>
                          ) : keyRole?.isPhysicalFk ? (
                            <DetailPopover
                              heading="Foreign key"
                              content={
                                keyRole.physicalFkTarget
                                  ? `Foreign key referencing ${keyRole.physicalFkTarget}`
                                  : 'Foreign key column'
                              }
                              ariaLabel={`Foreign key details for ${ariaLabelName}`}
                              contentMonospace={Boolean(keyRole.physicalFkTarget)}
                              scrollContainerRef={scrollContainerRef}
                              resetKey={badgePopoverResetKey}
                              triggerClassName="inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center rounded border border-outline bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-slate-700 hover:bg-slate-200 cursor-pointer"
                            >
                              FK <span className="sr-only">details for {ariaLabelName}</span>
                            </DetailPopover>
                          ) : null}
                          {similarity && similarity.similarColumns.length > 0 ? (
                            <SimilarColumnsPopover
                              similarity={similarity}
                              ariaLabelName={ariaLabelName}
                              onFilterSimilarColumns={onFilterSimilarColumns}
                              scrollContainerRef={scrollContainerRef}
                            />
                          ) : null}
                          {drift ? (
                            <SchemaDriftInlineBadge
                              change={drift}
                              scrollContainerRef={scrollContainerRef}
                            />
                          ) : null}
                        </div>
                      )}
                      {isFkInherited && fkInheritance && (
                        <div className="min-w-0 flex items-center">
                          <DetailPopover
                            heading="FK inheritance"
                            content={`Inherits ${formatColumnAction(fkInheritance.inherited_action)} from ${fkInheritance.source_table_ref}.${fkInheritance.source_column} via ${fkInheritance.is_virtual ? 'virtual FK' : 'FK'} ${fkInheritance.constraint_name}`}
                            ariaLabel={`FK inheritance details for ${ariaLabelName}`}
                            triggerTestId={`fk-inherited-badge-${tKey}-${name}`}
                            contentMonospace
                            scrollContainerRef={scrollContainerRef}
                            resetKey={badgePopoverResetKey}
                            triggerClassName="inline-flex min-h-6 min-w-0 max-w-full items-center gap-1 truncate rounded-full border border-emerald-600 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium leading-none text-emerald-800 hover:bg-emerald-100 cursor-pointer"
                          >
                            <LinkHorizontal className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                            <span className="truncate">
                              Inherited from {fkInheritance.source_table_ref}.
                              {fkInheritance.source_column}
                            </span>{' '}
                            <span className="sr-only">details for {ariaLabelName}</span>
                          </DetailPopover>
                        </div>
                      )}
                      {isFkOverridden && fkInheritance && (
                        <div className="min-w-0 flex items-center">
                          <DetailPopover
                            heading="Custom override"
                            content={`Custom override — breaks inheritance from ${fkInheritance.source_table_ref}.${fkInheritance.source_column} (${formatColumnAction(fkInheritance.inherited_action)})`}
                            ariaLabel={`Custom override details for ${ariaLabelName}`}
                            triggerTestId={`fk-overridden-badge-${tKey}-${name}`}
                            contentMonospace
                            scrollContainerRef={scrollContainerRef}
                            resetKey={badgePopoverResetKey}
                            triggerClassName="inline-flex min-h-6 min-w-0 max-w-full items-center gap-1 truncate rounded-full border border-amber-600 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium leading-none text-amber-900 hover:bg-amber-100 cursor-pointer"
                          >
                            <SlidersHorizontal
                              className="h-2.5 w-2.5 shrink-0"
                              aria-hidden="true"
                            />
                            <span className="truncate">Custom override</span>{' '}
                            <span className="sr-only">details for {ariaLabelName}</span>
                          </DetailPopover>
                        </div>
                      )}
                      {isFkConflict && fkInheritance && (
                        <div className="min-w-0 flex items-center">
                          <DetailPopover
                            heading="FK conflict"
                            content={
                              fkInheritance.conflict_reason ??
                              `Conflicts with inherited rule from ${fkInheritance.source_table_ref}.${fkInheritance.source_column}`
                            }
                            ariaLabel={`FK conflict details for ${ariaLabelName}`}
                            triggerTestId={`fk-conflict-badge-${tKey}-${name}`}
                            contentMonospace
                            scrollContainerRef={scrollContainerRef}
                            resetKey={badgePopoverResetKey}
                            triggerClassName="inline-flex min-h-6 min-w-0 max-w-full items-center gap-1 truncate rounded-full border border-rose-600 bg-rose-50 px-1.5 py-0.5 text-[10px] font-medium leading-none text-rose-800 hover:bg-rose-100 cursor-pointer"
                          >
                            <TriangleExclamationPoint
                              className="h-2.5 w-2.5 shrink-0"
                              aria-hidden="true"
                            />
                            <span className="truncate">FK conflict</span>{' '}
                            <span className="sr-only">details for {ariaLabelName}</span>
                          </DetailPopover>
                        </div>
                      )}
                    </div>
                    <div role="cell" aria-colindex={outputNameColIndex} className="pr-2 min-w-0">
                      <OutputNameCell
                        tableKey={tKey}
                        sourceName={name}
                        ariaLabelName={ariaLabelName}
                        outputName={col?.output_name}
                        allowed={Boolean(col && col.action !== 'drop')}
                        editable={rowEditable}
                        readOnlyDescribedBy={outputReadOnlyDescribedBy}
                        conflictMessage={resolvedOutputNameConflict}
                        onChangeOutputName={(nextOutputName) =>
                          onPatchColumn(tKey, name, { output_name: nextOutputName })
                        }
                      />
                    </div>
                    <div
                      role="cell"
                      aria-colindex={notesColIndex}
                      className="flex justify-center pr-1"
                    >
                      {col ? (
                        (() => {
                          const trimmedComment = col.comment?.trim() ?? '';
                          const hasComment = trimmedComment.length > 0;
                          const isCommentOpen = activeCommentTarget?.rowKey === rowKey;
                          const buttonLabel = rowEditable
                            ? hasComment
                              ? `Edit comment for ${ariaLabelName}`
                              : `Add comment for ${ariaLabelName}`
                            : hasComment
                              ? `View comment for ${ariaLabelName}`
                              : `No comment for ${ariaLabelName}`;
                          return (
                            <button
                              type="button"
                              aria-label={buttonLabel}
                              aria-haspopup="dialog"
                              aria-expanded={isCommentOpen}
                              aria-controls={isCommentOpen ? commentPopoverId : undefined}
                              title={
                                hasComment
                                  ? trimmedComment
                                  : rowEditable
                                    ? `Add comment for ${ariaLabelName}`
                                    : (preservedControlTitle ?? 'Policy version is read-only.')
                              }
                              onClick={(e) => {
                                if (isCommentOpen) {
                                  setActiveCommentTarget(null);
                                } else {
                                  setActiveCommentTarget({
                                    rowKey,
                                    tableKey: tKey,
                                    columnName: name,
                                    triggerEl: e.currentTarget,
                                    initialComment: trimmedComment,
                                    editable: rowEditable,
                                    readOnlyReason: preservedControlTitle,
                                  });
                                }
                              }}
                              className={`inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors ${
                                hasComment
                                  ? 'bg-indigo-100 text-indigo-800 ring-1 ring-indigo-300 hover:bg-indigo-200/70'
                                  : 'text-slate-500 hover:bg-slate-100 hover:text-slate-700'
                              } ${isCommentOpen ? 'ring-2 ring-indigo-500' : ''}`}
                            >
                              {hasComment ? (
                                <MessageSquareText className="h-3.5 w-3.5" aria-hidden="true" />
                              ) : (
                                <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
                              )}
                            </button>
                          );
                        })()
                      ) : (
                        <span className="text-slate-400" aria-hidden="true">
                          —
                        </span>
                      )}
                    </div>
                    <div
                      role="cell"
                      aria-colindex={classificationColIndex}
                      className="pr-2 min-w-0"
                    >
                      {col ? (
                        <Select
                          aria-label={`Classification for ${ariaLabelName}`}
                          disabled={!rowEditable}
                          aria-describedby={rowControlDisabledReasonId}
                          value={col.classification ?? ''}
                          onChange={(e) =>
                            onPatchColumn(tKey, name, { classification: asLabel(e.target.value) })
                          }
                          className="w-full rounded-md px-2 py-1 text-xs"
                        >
                          <option value="">Unclassified</option>
                          {POLICY_CLASSIFICATION_LABELS.map((l) => (
                            <option key={l} value={l}>
                              {formatClassificationLabel(l)}
                            </option>
                          ))}
                        </Select>
                      ) : (
                        <ClassificationBadge label={catalogLabel} />
                      )}
                    </div>
                    {showRuleSourceColumn && (
                      <div
                        role="cell"
                        aria-colindex={ruleSourceColIndex}
                        className="pr-2 min-w-0 flex flex-col justify-center gap-0.5"
                      >
                        {policyInheritance?.origin === 'locked_by_parent' ? (
                          <>
                            <DetailPopover
                              heading="Locked by parent policy"
                              content={
                                preservedControlTitle ??
                                'Locked by parent policy — mandatory parent rule cannot be overridden or removed.'
                              }
                              ariaLabel={`Parent policy lock details for ${ariaLabelName}`}
                              triggerTestId={`rule-source-badge-${tKey}-${name}`}
                              scrollContainerRef={scrollContainerRef}
                              resetKey={badgePopoverResetKey}
                              triggerClassName="inline-flex min-h-6 w-fit items-center gap-1 rounded-full border border-amber-600 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-900 hover:bg-amber-100 cursor-pointer"
                            >
                              <Lock className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                              <span>Locked by parent</span>
                            </DetailPopover>
                            <span className="truncate text-[10px] text-slate-500">
                              Mandatory parent rule
                            </span>
                          </>
                        ) : policyInheritance?.origin === 'overridden' ? (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              data-testid={`rule-source-badge-${tKey}-${name}`}
                              className="inline-flex w-fit items-center rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-800"
                            >
                              Overridden
                            </span>
                            {editable && !isRowPreserved && onRevertPolicyInheritance && (
                              <button
                                type="button"
                                aria-label={`Revert ${ariaLabelName} to parent rule`}
                                onClick={() =>
                                  onRevertPolicyInheritance(
                                    tKey,
                                    name,
                                    policyInheritance.parent_rule ?? null,
                                  )
                                }
                                className="inline-flex items-center gap-0.5 text-[11px] font-medium text-indigo-700 hover:text-indigo-900 hover:underline"
                              >
                                <RotateCcw className="h-2.5 w-2.5" aria-hidden="true" />
                                Revert
                              </button>
                            )}
                          </div>
                        ) : policyInheritance?.origin === 'inherited_new' ? (
                          <>
                            <span
                              data-testid={`rule-source-badge-${tKey}-${name}`}
                              className="inline-flex w-fit items-center rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-800"
                            >
                              Inherited
                              {policyInheritance.introduced_in_parent_version
                                ? ` (new in v${policyInheritance.introduced_in_parent_version})`
                                : ' (new)'}
                            </span>
                            {policyInheritance.introduced_in_parent_version && (
                              <span className="truncate text-[10px] text-emerald-700">
                                From parent v{policyInheritance.introduced_in_parent_version}
                              </span>
                            )}
                          </>
                        ) : policyInheritance?.origin === 'child_only' ? (
                          <span
                            data-testid={`rule-source-badge-${tKey}-${name}`}
                            className="inline-flex w-fit items-center rounded-full border border-violet-200 bg-violet-50 px-2 py-0.5 text-[10px] font-semibold text-violet-800"
                          >
                            Child only
                          </span>
                        ) : col ? (
                          <span
                            data-testid={`rule-source-badge-${tKey}-${name}`}
                            className="inline-flex w-fit items-center rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-700"
                          >
                            Inherited
                          </span>
                        ) : (
                          <span className="text-[10px] text-slate-400">—</span>
                        )}
                      </div>
                    )}
                    <div role="cell" aria-colindex={actionColIndex} className="pr-2 min-w-0">
                      {col ? (
                        isFkInherited && fkInheritance ? (
                          <div className="flex items-center gap-1.5 min-w-0">
                            <DetailPopover
                              heading="Inherited action"
                              content={`${formatColumnAction(fkInheritance.inherited_action)} — synced with ${fkInheritance.source_table_ref}.${fkInheritance.source_column}`}
                              ariaLabel={`Inherited action details for ${ariaLabelName}`}
                              contentMonospace
                              scrollContainerRef={scrollContainerRef}
                              resetKey={badgePopoverResetKey}
                              triggerClassName="inline-flex min-h-6 min-w-0 max-w-full items-center gap-1 truncate rounded-md border border-emerald-600 bg-emerald-50/80 px-2 py-1 text-xs font-medium text-emerald-900 hover:bg-emerald-100 cursor-pointer"
                            >
                              <LinkHorizontal
                                className="h-3 w-3 shrink-0 text-emerald-700"
                                aria-hidden="true"
                              />
                              <span className="truncate">
                                {formatColumnAction(fkInheritance.inherited_action)}
                              </span>{' '}
                              <span className="sr-only">
                                inherited action details for {ariaLabelName}
                              </span>
                            </DetailPopover>
                            {rowEditable && onOverrideFkInheritance && (
                              <button
                                ref={fkFocusHandoff.register(fkOverrideTargetKey(rowKey))}
                                type="button"
                                aria-label={`Override inherited FK rule for ${ariaLabelName}`}
                                onClick={() => {
                                  fkFocusHandoff.requestFocus(
                                    [fkSelectTargetKey(rowKey), fkRevertTargetKey(rowKey)],
                                    { waitForRemoval: [fkOverrideTargetKey(rowKey)] },
                                  );
                                  if (announceFkStatus) {
                                    setFkStatusMessage(
                                      `Overrode inherited FK rule for ${ariaLabelName}.`,
                                    );
                                  }
                                  onOverrideFkInheritance(tKey, name, fkInheritance);
                                }}
                                className="shrink-0 rounded-md border border-outline bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:border-amber-600 hover:bg-amber-50 hover:text-amber-900 transition-colors"
                              >
                                Override
                              </button>
                            )}
                          </div>
                        ) : (
                          <div className="flex items-center gap-1.5 min-w-0">
                            <div className="min-w-0 flex-1">
                              <ActionGuardrailField
                                selectRef={getActionSelectRef(rowKey)}
                                ariaLabel={`Action for ${ariaLabelName}`}
                                value={col.action}
                                actions={POLICY_COLUMN_ACTIONS}
                                forbiddenSet={forbiddenSet}
                                isCurrentActionForbidden={isCurrentActionForbidden}
                                disabled={!rowEditable}
                                extraDescribedBy={rowControlDisabledReasonId}
                                onChange={(nextValue) => {
                                  const nextAction = nextValue as ColumnAction;
                                  onPatchColumn(
                                    tKey,
                                    name,
                                    applyRuleActionChange(col, nextAction, {
                                      environment,
                                      classification: col.classification,
                                    }),
                                  );
                                }}
                                safeReplacementAction={safeReplacementAction}
                                showQuickFix={rowEditable}
                                onApplySafeReplacement={(safeAction) =>
                                  onPatchColumn(
                                    tKey,
                                    name,
                                    applyRuleActionChange(col, safeAction, {
                                      environment,
                                      classification: col.classification,
                                    }),
                                  )
                                }
                                forbiddenReason={forbiddenReason}
                                blockedHint={blockedHint}
                                containerClassName="flex flex-col gap-1"
                                controlRowClassName="flex items-center gap-1.5 min-w-0"
                                selectClassName="min-w-0 flex-1 rounded-md px-2 py-1 text-xs"
                                quickFixButtonClassName="px-2 py-1 text-[11px]"
                              />
                            </div>
                            {col.action === 'categorical' &&
                              col.transform_params?.differential_privacy === true && (
                                <DetailPopover
                                  heading="Differential privacy"
                                  content={`Differential privacy enabled (ε=${col.transform_params.dp_epsilon ?? 1.0}, min count=${col.transform_params.dp_min_category_count ?? 15})`}
                                  ariaLabel={`Differential privacy details for ${ariaLabelName}`}
                                  triggerTestId={`categorical-dp-badge-${tKey}-${name}`}
                                  scrollContainerRef={scrollContainerRef}
                                  resetKey={badgePopoverResetKey}
                                  triggerClassName="inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center rounded-full border border-emerald-600 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-emerald-800 hover:bg-emerald-100 cursor-pointer"
                                >
                                  DP <span className="sr-only">details for {ariaLabelName}</span>
                                </DetailPopover>
                              )}
                            {showLockForChildrenToggle && rowEditable && (
                              <button
                                type="button"
                                aria-pressed={Boolean(col.locked_for_children)}
                                aria-label={
                                  col.locked_for_children
                                    ? `Unlock ${ariaLabelName} for child policies`
                                    : `Lock ${ariaLabelName} for child policies`
                                }
                                title={
                                  col.locked_for_children
                                    ? 'Locked for child policies (click to unlock)'
                                    : 'Lock this rule so linked child policies cannot override or remove it'
                                }
                                onClick={() =>
                                  onPatchColumn(tKey, name, {
                                    locked_for_children: !col.locked_for_children,
                                  })
                                }
                                className={`inline-flex shrink-0 items-center justify-center rounded-md border p-1 transition-colors ${
                                  col.locked_for_children
                                    ? 'border-amber-600 bg-amber-50 text-amber-800 hover:bg-amber-100'
                                    : 'border-outline bg-white text-slate-600 hover:border-slate-600 hover:text-slate-800'
                                }`}
                              >
                                <Lock className="h-3 w-3" aria-hidden="true" />
                              </button>
                            )}
                            {rowEditable && isFkOverridden && onRevertFkInheritance && (
                              <button
                                ref={fkFocusHandoff.register(fkRevertTargetKey(rowKey))}
                                type="button"
                                aria-label={`Revert ${ariaLabelName} to inherited FK rule`}
                                title="Revert to inherited parent PK rule"
                                onClick={() => {
                                  fkFocusHandoff.requestFocus([fkOverrideTargetKey(rowKey)], {
                                    waitForRemoval: [fkRevertTargetKey(rowKey)],
                                  });
                                  if (announceFkStatus) {
                                    setFkStatusMessage(
                                      `Reverted ${ariaLabelName} to inherited FK rule.`,
                                    );
                                  }
                                  onRevertFkInheritance(tKey, name);
                                }}
                                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-emerald-600 bg-emerald-50 px-1.5 py-1 text-[11px] font-medium text-emerald-800 hover:bg-emerald-100 transition-colors"
                              >
                                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                                Revert
                              </button>
                            )}
                            {rowEditable && isFkConflict && fkInheritance && (
                              <div className="flex shrink-0 items-center gap-1">
                                {onOverrideFkInheritance && (
                                  <button
                                    ref={fkFocusHandoff.register(
                                      fkConflictOverrideTargetKey(rowKey),
                                    )}
                                    type="button"
                                    aria-label={`Override inherited FK rule for ${ariaLabelName}`}
                                    title="Mark current rule as intentional FK override"
                                    onClick={() => {
                                      fkFocusHandoff.requestFocus(
                                        [fkSelectTargetKey(rowKey), fkRevertTargetKey(rowKey)],
                                        { waitForRemoval: [fkConflictOverrideTargetKey(rowKey)] },
                                      );
                                      if (announceFkStatus) {
                                        setFkStatusMessage(
                                          `Overrode inherited FK rule for ${ariaLabelName}.`,
                                        );
                                      }
                                      if (col.action === 'keep') {
                                        onPatchColumn(tKey, name, { fk_override: true });
                                      } else {
                                        onOverrideFkInheritance(tKey, name, fkInheritance);
                                      }
                                    }}
                                    className="rounded-md border border-amber-600 bg-amber-50 px-1.5 py-1 text-[11px] font-medium text-amber-900 hover:bg-amber-100 transition-colors"
                                  >
                                    Override
                                  </button>
                                )}
                                {onRevertFkInheritance && (
                                  <button
                                    ref={fkFocusHandoff.register(fkConflictRevertTargetKey(rowKey))}
                                    type="button"
                                    aria-label={`Revert ${ariaLabelName} to inherited FK rule`}
                                    title="Revert to inherited parent PK rule"
                                    onClick={() => {
                                      fkFocusHandoff.requestFocus([fkOverrideTargetKey(rowKey)], {
                                        waitForRemoval: [fkConflictRevertTargetKey(rowKey)],
                                      });
                                      if (announceFkStatus) {
                                        setFkStatusMessage(
                                          `Reverted ${ariaLabelName} to inherited FK rule.`,
                                        );
                                      }
                                      onRevertFkInheritance(tKey, name);
                                    }}
                                    className="rounded-md border border-emerald-600 bg-emerald-50 px-1.5 py-1 text-[11px] font-medium text-emerald-800 hover:bg-emerald-100 transition-colors"
                                  >
                                    Revert
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        )
                      ) : (
                        <span className="text-slate-500">
                          {tableIncluded ? 'denied' : 'table excluded'}
                        </span>
                      )}
                    </div>
                    {keyNameColumn && (
                      <div role="cell" aria-colindex={keyNameColIndex} className="pr-2 min-w-0">
                        {isFkInherited && fkInheritance ? (
                          <DetailPopover
                            heading="Inherited key"
                            content={
                              fkInheritance.inherited_key_name
                                ? `Inherited key: ${fkInheritance.inherited_key_name}`
                                : 'Synced from parent PK'
                            }
                            ariaLabel={`Inherited key details for ${ariaLabelName}`}
                            contentMonospace={Boolean(fkInheritance.inherited_key_name)}
                            scrollContainerRef={scrollContainerRef}
                            resetKey={badgePopoverResetKey}
                            triggerClassName="inline-flex min-h-6 min-w-6 max-w-full items-center truncate rounded px-1 font-mono text-xs text-emerald-800 hover:bg-emerald-50 cursor-pointer"
                          >
                            <span className="truncate">
                              {fkInheritance.inherited_key_name ?? '—'}
                            </span>{' '}
                            <span className="sr-only">
                              inherited key details for {ariaLabelName}
                            </span>
                          </DetailPopover>
                        ) : col && actionSupportsKeyName(col.action, col.transform_params) ? (
                          (() => {
                            const keyRequired = actionRequiresKeyName(col.action);
                            const missingRequiredKey = keyRequired && !col.key_name?.trim();
                            const missingRequiredKeyError = missingRequiredKey
                              ? col.key_name && col.key_name.length > 0
                                ? 'Key name cannot be whitespace-only.'
                                : 'Key name is required.'
                              : null;
                            const keyErrorId = missingRequiredKey
                              ? `${rowReasonBaseId}-key-err`
                              : undefined;
                            const keyDescribedBy =
                              [rowControlDisabledReasonId, keyErrorId].filter(Boolean).join(' ') ||
                              undefined;
                            const keyControl =
                              !keyNameColumn.canReadKeys || (!keysLoading && Boolean(keysError)) ? (
                                <TextInput
                                  aria-label={`Key name for ${ariaLabelName}`}
                                  disabled={!rowEditable}
                                  required={keyRequired}
                                  aria-required={keyRequired || undefined}
                                  invalid={missingRequiredKey}
                                  aria-describedby={keyDescribedBy}
                                  value={col.key_name ?? ''}
                                  onChange={(e) =>
                                    onPatchColumn(tKey, name, {
                                      key_name: e.target.value || null,
                                    })
                                  }
                                  placeholder={keyRequired ? 'Key required' : 'patient-token-key'}
                                  className="w-full min-w-[7.5rem] rounded-md px-2 py-1 font-mono text-xs"
                                />
                              ) : keysLoading ? (
                                <Select
                                  aria-label={`Key name for ${ariaLabelName}`}
                                  disabled
                                  required={keyRequired}
                                  aria-required={keyRequired || undefined}
                                  aria-describedby={keyDescribedBy}
                                  value={col.key_name ?? ''}
                                  onChange={() => {}}
                                  className="w-full min-w-[7.5rem] rounded-md px-2 py-1 font-mono text-xs"
                                >
                                  {col.key_name ? (
                                    <option value={col.key_name}>{col.key_name}</option>
                                  ) : (
                                    <option value="">Loading keys…</option>
                                  )}
                                </Select>
                              ) : (
                                <Select
                                  aria-label={`Key name for ${ariaLabelName}`}
                                  disabled={!rowEditable}
                                  required={keyRequired}
                                  aria-required={keyRequired || undefined}
                                  invalid={missingRequiredKey}
                                  aria-describedby={keyDescribedBy}
                                  value={col.key_name ?? ''}
                                  onChange={(e) =>
                                    onPatchColumn(tKey, name, {
                                      key_name: e.target.value || null,
                                    })
                                  }
                                  className="w-full min-w-[7.5rem] rounded-md px-2 py-1 font-mono text-xs"
                                >
                                  <option value="">
                                    {keyRequired ? 'Select key (required)…' : 'Select key…'}
                                  </option>
                                  {col.key_name &&
                                    !keyNameColumn.tokenizationKeys.some(
                                      (k) => k.name === col.key_name,
                                    ) && (
                                      <option value={col.key_name}>
                                        {col.key_name} (unregistered)
                                      </option>
                                    )}
                                  {keyNameColumn.tokenizationKeys.map((k) => (
                                    <option key={k.id} value={k.name}>
                                      {k.name} (v{k.version})
                                    </option>
                                  ))}
                                </Select>
                              );
                            return (
                              <div className="min-w-0">
                                {keyControl}
                                {missingRequiredKeyError && (
                                  <FieldError id={keyErrorId} live="polite" compact>
                                    {missingRequiredKeyError}
                                  </FieldError>
                                )}
                              </div>
                            );
                          })()
                        ) : (
                          <span className="text-slate-400" aria-hidden="true">
                            —
                          </span>
                        )}
                      </div>
                    )}
                    <div role="cell" aria-colindex={parametersColIndex} className="pr-2 min-w-0">
                      {col ? (
                        isFkInherited && fkInheritance ? (
                          <DetailPopover
                            heading="Synced parameters"
                            content={`Parameters synced from ${fkInheritance.source_table_ref}.${fkInheritance.source_column}`}
                            ariaLabel={`Synced parameters details for ${ariaLabelName}`}
                            contentMonospace
                            scrollContainerRef={scrollContainerRef}
                            resetKey={badgePopoverResetKey}
                            triggerClassName="inline-flex min-h-6 min-w-0 max-w-full items-center truncate rounded-md border border-emerald-600 bg-emerald-50/60 px-2 py-0.5 text-[11px] font-medium text-emerald-800 hover:bg-emerald-100 cursor-pointer"
                          >
                            <span className="truncate">Synced from parent PK</span>{' '}
                            <span className="sr-only">details for {ariaLabelName}</span>
                          </DetailPopover>
                        ) : (
                          (() => {
                            const paramsSummary = summarizeColumnParams(col, presetsById);
                            const parameterDisabledReason = rowParametersDisabled
                              ? (preservedControlTitle ?? 'Policy version is read-only.')
                              : undefined;
                            return (
                              <SoftDisabledButton
                                type="button"
                                aria-label={`Configure parameters for ${ariaLabelName}: ${paramsSummary}`}
                                aria-pressed={isConfiguring}
                                disabled={rowParametersDisabled}
                                disabledReason={parameterDisabledReason}
                                title={rowParametersDisabled ? undefined : paramsSummary}
                                onClick={(e) => onConfigureColumn?.(tKey, name, e.currentTarget)}
                                className={`inline-flex max-w-full items-center truncate rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                                  isConfiguring
                                    ? 'border-primary bg-indigo-100 text-indigo-950'
                                    : rowParametersDisabled
                                      ? 'border-outline bg-slate-100 text-slate-700'
                                      : 'border-outline bg-slate-100 text-slate-700 hover:border-primary hover:bg-indigo-50 hover:text-indigo-900'
                                }`}
                              >
                                <span className="truncate">{paramsSummary}</span>
                              </SoftDisabledButton>
                            );
                          })()
                        )
                      ) : (
                        <span className="text-slate-500" aria-hidden="true">
                          —
                        </span>
                      )}
                    </div>
                    {canPreview && (
                      <div
                        role="cell"
                        aria-colindex={previewColIndex}
                        className="flex justify-center"
                      >
                        {col ? (
                          <button
                            type="button"
                            aria-label={`Preview ${ariaLabelName}`}
                            aria-pressed={isPreviewing}
                            title={
                              isPreviewing
                                ? `Previewing ${ariaLabelName}`
                                : `Preview ${ariaLabelName}`
                            }
                            onClick={(e) => onPreviewColumn?.(tKey, name, e.currentTarget)}
                            className={`inline-flex items-center justify-center rounded-md p-1.5 transition-colors ${
                              isPreviewing
                                ? 'bg-indigo-100 text-indigo-800 ring-1 ring-indigo-300'
                                : 'text-slate-500 hover:bg-indigo-50 hover:text-indigo-700'
                            }`}
                          >
                            <Search className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        ) : (
                          <span className="text-slate-400" aria-hidden="true">
                            —
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
        {activeCommentTarget && (
          <ColumnCommentPopover
            key={activeCommentTarget.rowKey}
            id={commentPopoverId}
            target={activeCommentTarget}
            scrollContainerRef={scrollContainerRef}
            onSave={handleSaveComment}
            onClose={closeCommentPopover}
          />
        )}
      </ScrollableRegion>
      {!editable && (
        <span id={readOnlyReasonId} className="sr-only">
          Policy version is read-only.
        </span>
      )}
      {announceFkStatus && (
        <LiveStatusRegion
          message={fkStatusMessage}
          tone="info"
          variant="inline"
          testId="fk-inheritance-status"
          className="sr-only"
        />
      )}
    </>
  );
}
