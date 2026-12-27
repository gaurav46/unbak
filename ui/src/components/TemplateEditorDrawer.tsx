import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  CircleExclamationPoint,
  CodeXml,
  Eye,
  Lock,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import { previewPolicyColumns } from '../api/hooks';
import type {
  ClassificationLabel,
  NullReferenceBehavior,
  PolicyColumnRule,
  PolicyEnvironment,
  PolicyPreviewRequest,
  PolicyPreviewResponse,
  PolicyTableRule,
  TransformParams,
} from '../api/types';
import { isLowerEnvActionForbidden } from '../lib/lowerEnvGuardrails';
import {
  LIQUID_FILTERS,
  type LiquidFilterSpec,
  validateTemplateExpression,
} from '../lib/templateParser';
import { formatColumnActionLabel } from '../lib/transformParams';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { ActionButton, OutlinedButton } from './FormControls';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ScrollableRegion } from './ScrollableRegion';
import { SlideOverDrawer } from './SlideOverDrawer';
import { UnsavedChangesDialog } from './UnsavedChangesDialog';

export interface TemplateEditorDrawerProps {
  policyId: string;
  snapshotId: string | null;
  environment: PolicyEnvironment;
  tableRule: PolicyTableRule;
  columnRule: PolicyColumnRule;
  catalogClassifications?: ReadonlyMap<string, ClassificationLabel>;
  editable: boolean;
  canPreview: boolean;
  onApply: (patch: Partial<PolicyColumnRule>) => void;
  onClose: () => void;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
}

const PREVIEW_DEBOUNCE_MS = 260;

interface TemplatePreviewState {
  dataKey: string | null;
  rows: PolicyPreviewResponse['rows'] | null;
  errorKey: string | null;
  error: string | null;
  fetchingKey: string | null;
}

const INITIAL_PREVIEW_STATE: TemplatePreviewState = {
  dataKey: null,
  rows: null,
  errorKey: null,
  error: null,
  fetchingKey: null,
};

const FILTER_CATEGORIES: readonly LiquidFilterSpec['category'][] = [
  'Case',
  'Substring',
  'Replace & Trim',
  'Affix & Encode',
  'Utility',
];

export function TemplateEditorDrawer({
  policyId,
  snapshotId,
  environment,
  tableRule,
  columnRule,
  catalogClassifications,
  editable,
  canPreview,
  onApply,
  onClose,
  returnFocusRef,
}: TemplateEditorDrawerProps) {
  const titleId = useId();
  const colListboxId = `${titleId}-col-listbox`;
  const filterPickerId = `${titleId}-filter-picker`;
  const helperTextId = `${titleId}-helper-text`;
  const validationErrorId = `${titleId}-validation-error`;
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const insertColButtonRef = useRef<HTMLButtonElement | null>(null);
  const colListboxRef = useRef<HTMLDivElement | null>(null);
  const filtersButtonRef = useRef<HTMLButtonElement | null>(null);
  const filterPickerRef = useRef<HTMLDivElement | null>(null);
  const filterSearchInputRef = useRef<HTMLInputElement | null>(null);
  const applyButtonRef = useRef<HTMLButtonElement | null>(null);
  const focusRafRef = useRef<number | null>(null);

  const initialTemplate = columnRule.transform_params?.template ?? 'REDACTED';
  const initialPreserveNulls = columnRule.transform_params?.preserve_nulls !== false;
  const initialOnNullRef: NullReferenceBehavior =
    columnRule.transform_params?.on_null_reference ?? 'empty';

  const [templateExpr, setTemplateExpr] = useState(initialTemplate);
  const [preserveNulls, setPreserveNulls] = useState(initialPreserveNulls);
  const [onNullRef, setOnNullRef] = useState<NullReferenceBehavior>(initialOnNullRef);

  // Autocomplete popover state (triggered on `{{` or via "Insert column" button)
  const [colMenuOpen, setColMenuOpen] = useState(false);
  const [colFilter, setColFilter] = useState('');
  const [colHighlightIdx, setColHighlightIdx] = useState(0);
  const [autocompleteReplaceStart, setAutocompleteReplaceStart] = useState<number | null>(null);

  // 19-filter picker popover state
  const [filterPickerOpen, setFilterPickerOpen] = useState(false);
  const [filterQuery, setFilterQuery] = useState('');
  const [unsavedDialogOpen, setUnsavedDialogOpen] = useState(false);

  const debounceTimerRef = useRef<number | null>(null);
  const activeControllerRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);
  const [previewState, setPreviewState] = useState<TemplatePreviewState>(INITIAL_PREVIEW_STATE);

  const effectiveClassification =
    columnRule.classification ?? catalogClassifications?.get(columnRule.column) ?? null;

  const validation = useMemo(
    () =>
      validateTemplateExpression(templateExpr, {
        targetColumn: columnRule.column,
        tableColumns: tableRule.columns,
        environment,
        catalogClassifications,
      }),
    [templateExpr, columnRule.column, tableRule.columns, environment, catalogClassifications],
  );

  // Available sibling columns for `{{` autocomplete (excludes self and dropped columns)
  const availableSiblings = useMemo(() => {
    const query = colFilter.trim().toLowerCase();
    return tableRule.columns
      .filter((col) => {
        if (col.column === columnRule.column) return false;
        if (col.action === 'drop') return false;
        if (query && !col.column.toLowerCase().includes(query)) return false;
        return true;
      })
      .map((col) => {
        const label = col.classification ?? catalogClassifications?.get(col.column);
        const lowerEnvBlocked =
          environment === 'lower-env' &&
          label !== undefined &&
          isLowerEnvActionForbidden(environment, label, col.action);
        return {
          column: col.column,
          action: col.action,
          classification: label,
          lowerEnvBlocked,
        };
      });
  }, [tableRule.columns, columnRule.column, colFilter, environment, catalogClassifications]);

  const filteredLiquidFilters = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return LIQUID_FILTERS;
    return LIQUID_FILTERS.filter(
      (f) =>
        f.name.toLowerCase().includes(q) ||
        f.description.toLowerCase().includes(q) ||
        f.category.toLowerCase().includes(q),
    );
  }, [filterQuery]);

  const isDirty =
    templateExpr !== initialTemplate ||
    preserveNulls !== initialPreserveNulls ||
    onNullRef !== initialOnNullRef;

  const isColMenuVisible = colMenuOpen && editable;
  const isFilterPickerVisible = filterPickerOpen && editable;
  const safeColHighlightIdx =
    availableSiblings.length > 0 ? Math.min(colHighlightIdx, availableSiblings.length - 1) : 0;
  const activeOptionId =
    isColMenuVisible && availableSiblings.length > 0
      ? `${colListboxId}-option-${safeColHighlightIdx}`
      : undefined;

  const armColMenuFocusRestore = useDismissFocusRestore({
    isVisible: isColMenuVisible,
    returnFocusRef: textareaRef,
    fallbackToMainContent: false,
  });

  const armFilterPickerFocusRestore = useDismissFocusRestore({
    isVisible: isFilterPickerVisible,
    returnFocusRef: filtersButtonRef,
    fallbackToMainContent: false,
  });

  const armResetFocusRestore = useDismissFocusRestore({
    isVisible: editable && isDirty,
    returnFocusRef: textareaRef,
    fallbackRef: applyButtonRef,
    fallbackToMainContent: false,
  });

  useEffect(() => {
    return () => {
      if (focusRafRef.current !== null) {
        window.cancelAnimationFrame(focusRafRef.current);
        focusRafRef.current = null;
      }
    };
  }, []);

  const scheduleTextareaFocus = (el: HTMLTextAreaElement | null, caretPos: number) => {
    if (focusRafRef.current !== null) {
      window.cancelAnimationFrame(focusRafRef.current);
    }
    focusRafRef.current = window.requestAnimationFrame(() => {
      focusRafRef.current = null;
      if (el?.isConnected) {
        el.focus();
        el.setSelectionRange(caretPos, caretPos);
      }
    });
  };

  useEffect(() => {
    if (!isFilterPickerVisible) return;
    const node = filterPickerRef.current;
    if (!node) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        armFilterPickerFocusRestore();
        setFilterPickerOpen(false);
      }
    };
    node.addEventListener('keydown', handleKeyDown);
    return () => node.removeEventListener('keydown', handleKeyDown);
  }, [isFilterPickerVisible, armFilterPickerFocusRestore]);

  useEffect(() => {
    if (!isColMenuVisible && !isFilterPickerVisible) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;

      if (
        isColMenuVisible &&
        !colListboxRef.current?.contains(target) &&
        !insertColButtonRef.current?.contains(target) &&
        !textareaRef.current?.contains(target)
      ) {
        setColMenuOpen(false);
        setAutocompleteReplaceStart(null);
      }

      if (
        isFilterPickerVisible &&
        !filterPickerRef.current?.contains(target) &&
        !filtersButtonRef.current?.contains(target)
      ) {
        setFilterPickerOpen(false);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [isColMenuVisible, isFilterPickerVisible]);

  const previewEnabled = canPreview && validation.valid;

  const previewPayload: PolicyPreviewRequest = useMemo(() => {
    const draftParams: TransformParams = {
      template: templateExpr,
      preserve_nulls: preserveNulls,
      on_null_reference: onNullRef,
    };
    const patchedTable: PolicyTableRule = {
      ...tableRule,
      columns: tableRule.columns.map((c) =>
        c.column === columnRule.column
          ? {
              ...c,
              action: 'template',
              key_name: null,
              preset_id: null,
              transform_params: draftParams,
            }
          : c,
      ),
    };
    return {
      snapshot_id: snapshotId,
      table_rule: patchedTable,
      column: columnRule.column,
      use_unmasked: false,
    };
  }, [tableRule, columnRule.column, templateExpr, preserveNulls, onNullRef, snapshotId]);

  const activeRequestKey = useMemo(
    () => (previewEnabled ? JSON.stringify({ policyId, previewPayload }) : ''),
    [previewEnabled, policyId, previewPayload],
  );

  const cancelActivePreview = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (activeControllerRef.current !== null) {
      activeControllerRef.current.abort();
      activeControllerRef.current = null;
    }
  }, []);

  const executePreviewRequest = useCallback(
    (requestKey: string, payload: PolicyPreviewRequest) => {
      cancelActivePreview();
      const controller = new AbortController();
      activeControllerRef.current = controller;
      const seq = ++requestSeqRef.current;

      setPreviewState((prev) => ({
        ...prev,
        errorKey: null,
        error: null,
        fetchingKey: requestKey,
      }));

      void previewPolicyColumns(policyId, payload, controller.signal)
        .then((response) => {
          if (controller.signal.aborted || seq !== requestSeqRef.current) return;
          activeControllerRef.current = null;
          setPreviewState({
            dataKey: requestKey,
            rows: response.rows,
            errorKey: null,
            error: null,
            fetchingKey: null,
          });
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted || seq !== requestSeqRef.current) return;
          activeControllerRef.current = null;
          const message = err instanceof Error ? err.message : String(err);
          setPreviewState({
            dataKey: null,
            rows: null,
            errorKey: requestKey,
            error: message,
            fetchingKey: null,
          });
        });
    },
    [cancelActivePreview, policyId],
  );

  const previewPayloadRef = useRef(previewPayload);
  useEffect(() => {
    previewPayloadRef.current = previewPayload;
  }, [previewPayload]);

  // Debounced live row-aligned preview whenever the template is valid
  useEffect(() => {
    if (!previewEnabled) {
      cancelActivePreview();
      requestSeqRef.current += 1;
      return;
    }

    cancelActivePreview();
    requestSeqRef.current += 1;

    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      executePreviewRequest(activeRequestKey, previewPayloadRef.current);
    }, PREVIEW_DEBOUNCE_MS);

    return () => {
      cancelActivePreview();
      requestSeqRef.current += 1;
    };
  }, [previewEnabled, activeRequestKey, cancelActivePreview, executePreviewRequest]);

  const triggerManualPreview = () => {
    if (!previewEnabled) return;
    executePreviewRequest(activeRequestKey, previewPayload);
  };

  const handleTextareaChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const nextVal = e.target.value;
    const caret = e.target.selectionStart ?? nextVal.length;
    setTemplateExpr(nextVal);

    // Detect an open `{{` token immediately before the caret for inline column autocomplete
    const beforeCaret = nextVal.slice(0, caret);
    const lastOpen = beforeCaret.lastIndexOf('{{');
    const lastClose = beforeCaret.lastIndexOf('}}');
    if (lastOpen !== -1 && lastOpen > lastClose) {
      const inner = beforeCaret.slice(lastOpen + 2);
      if (!inner.includes('|') && /^[A-Za-z0-9_\s]*$/.test(inner)) {
        setAutocompleteReplaceStart(lastOpen);
        setColFilter(inner.trim());
        setColHighlightIdx(0);
        setColMenuOpen(true);
        setFilterPickerOpen(false);
        return;
      }
    }
    setColMenuOpen(false);
    setAutocompleteReplaceStart(null);
  };

  const insertColumnPlaceholder = (colName: string) => {
    const el = textareaRef.current;
    const caret = el?.selectionStart ?? templateExpr.length;
    const replaceStart = autocompleteReplaceStart ?? caret;
    const before = templateExpr.slice(0, replaceStart);
    const after = templateExpr.slice(caret);
    const hasTrailingClose = after.trimStart().startsWith('}}');
    const snippet = hasTrailingClose ? `{{ ${colName} ` : `{{ ${colName} }}`;
    const next = before + snippet + after;
    setTemplateExpr(next);
    setColMenuOpen(false);
    setAutocompleteReplaceStart(null);
    setColFilter('');
    scheduleTextareaFocus(el, before.length + snippet.length);
  };

  const insertLiquidFilter = (filter: LiquidFilterSpec) => {
    const el = textareaRef.current;
    const caret = el?.selectionStart ?? templateExpr.length;
    // If caret is inside `{{ ... }}` or right after `}}`, insert before the closing `}}`
    const beforeCaret = templateExpr.slice(0, caret);
    const afterCaret = templateExpr.slice(caret);
    const lastOpen = beforeCaret.lastIndexOf('{{');
    const lastClose = beforeCaret.lastIndexOf('}}');

    let insertAt = caret;
    if (lastOpen !== -1 && lastOpen > lastClose) {
      const nextClose = afterCaret.indexOf('}}');
      if (nextClose !== -1) {
        insertAt = caret + nextClose;
      }
    } else if (lastClose !== -1 && lastClose === caret - 2) {
      insertAt = caret - 2;
    }

    const prefix = templateExpr.slice(0, insertAt).replace(/\s+$/, '');
    const suffix = templateExpr.slice(insertAt);
    const needsSpace = suffix.startsWith('}}') ? ' ' : '';
    const next = `${prefix}${filter.insertSnippet}${needsSpace}${suffix}`;
    setTemplateExpr(next);
    setFilterPickerOpen(false);
    setFilterQuery('');
    scheduleTextareaFocus(el, prefix.length + filter.insertSnippet.length);
  };

  const closeFilterPicker = () => {
    armFilterPickerFocusRestore();
    setFilterPickerOpen(false);
  };

  const closeColMenu = () => {
    armColMenuFocusRestore();
    setColMenuOpen(false);
    setAutocompleteReplaceStart(null);
  };

  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!colMenuOpen) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setColMenuOpen(false);
      setAutocompleteReplaceStart(null);
      return;
    }
    if (availableSiblings.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setColHighlightIdx((prev) => (prev + 1) % availableSiblings.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setColHighlightIdx(
        (prev) => (prev - 1 + availableSiblings.length) % availableSiblings.length,
      );
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      const picked = availableSiblings[safeColHighlightIdx];
      if (picked && !picked.lowerEnvBlocked) {
        e.preventDefault();
        insertColumnPlaceholder(picked.column);
      }
    }
  };

  const handleReset = () => {
    armResetFocusRestore();
    setTemplateExpr(initialTemplate);
    setPreserveNulls(initialPreserveNulls);
    setOnNullRef(initialOnNullRef);
  };

  const isUnsavedDialogVisible = unsavedDialogOpen && editable && isDirty;

  const handleRequestClose = () => {
    if (editable && isDirty) {
      setUnsavedDialogOpen(true);
      return;
    }
    onClose();
  };

  const handleStayInEditor = () => {
    setUnsavedDialogOpen(false);
  };

  const handleDiscardAndClose = () => {
    setUnsavedDialogOpen(false);
    onClose();
  };

  const handleApply = () => {
    if (!editable || !validation.valid) return;
    setUnsavedDialogOpen(false);
    onApply({
      action: 'template',
      key_name: null,
      preset_id: null,
      transform_params: {
        template: templateExpr,
        preserve_nulls: preserveNulls,
        on_null_reference: onNullRef,
      },
    });
    onClose();
  };

  const previewError =
    previewEnabled && previewState.errorKey === activeRequestKey ? previewState.error : null;
  const isPreviewFetching = previewEnabled && previewState.fetchingKey === activeRequestKey;
  const isPreviewCurrent = previewEnabled && previewState.dataKey === activeRequestKey;
  const isPreviewUpdating =
    isPreviewFetching || (previewEnabled && previewError === null && !isPreviewCurrent);
  const previewRows = previewState.rows ?? [];
  const isPreviewStale = isPreviewUpdating && previewRows.length > 0;
  const previewSiblingCols = validation.referencedColumns.slice(0, 3);
  const visiblePreviewCount = Math.min(previewRows.length, 5);
  const validBannerMessage = validation.valid
    ? `Valid template · ${
        validation.referencedColumns.length === 0
          ? '0 sibling references'
          : `${validation.referencedColumns.length} sibling ${
              validation.referencedColumns.length === 1 ? 'reference' : 'references'
            }`
      }`
    : null;
  const previewStatusMessage =
    !previewEnabled || previewError !== null
      ? null
      : isPreviewUpdating
        ? isPreviewStale
          ? 'Updating row-aligned preview…'
          : 'Evaluating row-aligned preview…'
        : isPreviewCurrent
          ? previewRows.length === 0
            ? 'No sample rows returned.'
            : `Showing ${visiblePreviewCount} preview ${visiblePreviewCount === 1 ? 'row' : 'rows'}.`
          : null;
  const saveDisabledReason = !validation.valid
    ? (validation.errors[0] ?? 'Fix template validation errors before applying.')
    : undefined;

  const headerNode = (
    <div className="flex shrink-0 items-start justify-between gap-3 border-b border-outline px-6 py-4">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id={titleId} className="text-base font-semibold text-ink">
            Template Editor
          </h2>
          <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-mono text-[11px] font-medium text-emerald-700">
            template{effectiveClassification ? ` · ${effectiveClassification}` : ''}
          </span>
        </div>
        <p className="mt-1 truncate font-mono text-xs text-ink-muted">
          {tableRule.schema_name}.{tableRule.table_name}.{columnRule.column}
        </p>
      </div>
      <button
        type="button"
        onClick={handleRequestClose}
        aria-label="Close template editor"
        className="rounded-md p-1.5 text-ink-muted transition-colors hover:bg-surface-subtle hover:text-ink"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );

  const footerNode = (
    <div className="flex shrink-0 items-center justify-between gap-3 border-t border-outline bg-surface-subtle/40 px-6 py-3.5">
      <div>
        {editable && isDirty && (
          <button
            type="button"
            onClick={handleReset}
            className="inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium text-ink-muted transition-colors hover:bg-surface-subtle hover:text-ink"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            Reset
          </button>
        )}
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={handleRequestClose}
          className="rounded-md border border-outline bg-white px-3.5 py-1.5 text-xs font-medium text-ink transition-colors hover:bg-surface-subtle"
        >
          Cancel
        </button>
        <ActionButton
          ref={applyButtonRef}
          type="button"
          tone="success"
          size="sm"
          disabled={!editable || !validation.valid}
          onClick={handleApply}
        >
          Apply template
        </ActionButton>
      </div>
    </div>
  );

  return (
    <>
      <SlideOverDrawer
        open
        onClose={handleRequestClose}
        labelledBy={titleId}
        widthClassName="max-w-[540px]"
        returnFocusRef={returnFocusRef}
        header={headerNode}
        footer={footerNode}
        bodyClassName="space-y-6 px-6 py-5"
      >
        {/* Section 1: Template Expression */}
        <section aria-labelledby="tpl-expr-heading" className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label
              id="tpl-expr-heading"
              htmlFor="template-expression-input"
              className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-ink-muted"
            >
              <CodeXml className="h-3.5 w-3.5 text-ink-muted" aria-hidden="true" />
              Template Expression
            </label>
            <div className="flex items-center gap-1.5">
              <button
                ref={insertColButtonRef}
                type="button"
                disabled={!editable}
                aria-expanded={isColMenuVisible}
                aria-controls={isColMenuVisible ? colListboxId : undefined}
                onClick={() => {
                  const nextOpen = !colMenuOpen;
                  setColFilter('');
                  setAutocompleteReplaceStart(null);
                  setColHighlightIdx(0);
                  setColMenuOpen(nextOpen);
                  setFilterPickerOpen(false);
                  if (nextOpen) {
                    textareaRef.current?.focus();
                  }
                }}
                onKeyDown={(e) => {
                  if (isColMenuVisible && e.key === 'Escape' && !e.defaultPrevented) {
                    e.preventDefault();
                    e.stopPropagation();
                    setColMenuOpen(false);
                    setAutocompleteReplaceStart(null);
                  }
                }}
                className="inline-flex items-center gap-1 rounded-md border border-outline bg-white px-2.5 py-1 text-xs font-medium text-ink shadow-xs transition-colors hover:bg-surface-subtle disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Sparkles className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                Insert column
              </button>
              <button
                ref={filtersButtonRef}
                type="button"
                disabled={!editable}
                aria-expanded={isFilterPickerVisible}
                aria-controls={isFilterPickerVisible ? filterPickerId : undefined}
                onClick={() => {
                  setFilterPickerOpen((prev) => !prev);
                  setColMenuOpen(false);
                }}
                onKeyDown={(e) => {
                  if (isFilterPickerVisible && e.key === 'Escape' && !e.defaultPrevented) {
                    e.preventDefault();
                    e.stopPropagation();
                    setFilterPickerOpen(false);
                  }
                }}
                className="inline-flex items-center gap-1 rounded-md border border-outline bg-white px-2.5 py-1 text-xs font-medium text-ink shadow-xs transition-colors hover:bg-surface-subtle disabled:cursor-not-allowed disabled:opacity-50"
              >
                <SlidersHorizontal className="h-3.5 w-3.5 text-ink-muted" aria-hidden="true" />
                Filters ({LIQUID_FILTERS.length})
              </button>
            </div>
          </div>

          <div className="relative">
            <textarea
              ref={textareaRef}
              id="template-expression-input"
              role="combobox"
              aria-autocomplete="list"
              aria-haspopup="listbox"
              aria-expanded={isColMenuVisible}
              aria-controls={isColMenuVisible ? colListboxId : undefined}
              aria-activedescendant={activeOptionId}
              aria-invalid={!validation.valid}
              aria-describedby={
                validation.valid ? helperTextId : `${helperTextId} ${validationErrorId}`
              }
              rows={3}
              value={templateExpr}
              disabled={!editable}
              onChange={handleTextareaChange}
              onKeyDown={handleTextareaKeyDown}
              placeholder="{{ first_name | downcase }}.{{ last_name | downcase }}@example.test"
              spellCheck={false}
              className={`w-full rounded-lg border bg-surface-subtle/60 px-3 py-2.5 font-mono text-[13px] leading-relaxed text-ink placeholder:text-ink-muted/60 focus:bg-white focus:outline-hidden focus:ring-2 ${
                validation.valid
                  ? 'border-outline focus:border-emerald-500 focus:ring-emerald-500/20'
                  : 'border-rose-400 focus:border-rose-500 focus:ring-rose-500/20'
              }`}
            />

            {/* Floating Sibling Column Autocomplete */}
            {isColMenuVisible && (
              <div
                ref={colListboxRef}
                id={colListboxId}
                role="listbox"
                tabIndex={-1}
                aria-label="Sibling column suggestions"
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    closeColMenu();
                  }
                }}
                className="absolute left-0 right-0 z-20 mt-1 max-h-56 overflow-y-auto rounded-lg border border-outline bg-white p-1.5 shadow-lg"
              >
                <div className="flex items-center justify-between px-2 py-1 text-[11px] font-medium text-ink-muted">
                  <span>Sibling columns in {tableRule.table_name}</span>
                  <span className="font-mono">{availableSiblings.length} available</span>
                </div>
                {availableSiblings.length === 0 ? (
                  <p className="px-2 py-2 text-xs text-ink-muted">
                    No matching non-dropped sibling columns.
                  </p>
                ) : (
                  availableSiblings.map((sib, idx) => (
                    <button
                      key={sib.column}
                      id={`${colListboxId}-option-${idx}`}
                      type="button"
                      role="option"
                      aria-selected={idx === safeColHighlightIdx}
                      disabled={sib.lowerEnvBlocked}
                      onMouseDown={(e) => {
                        e.preventDefault();
                      }}
                      onClick={() => {
                        if (!sib.lowerEnvBlocked) insertColumnPlaceholder(sib.column);
                      }}
                      className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors ${
                        sib.lowerEnvBlocked
                          ? 'cursor-not-allowed opacity-50'
                          : idx === safeColHighlightIdx
                            ? 'bg-emerald-50 text-emerald-900'
                            : 'text-ink hover:bg-surface-subtle'
                      }`}
                    >
                      <span className="font-mono font-medium">{sib.column}</span>
                      <span className="flex items-center gap-1.5 text-[11px] text-ink-muted">
                        <span className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono">
                          {formatColumnActionLabel(sib.action)}
                        </span>
                        {sib.lowerEnvBlocked && (
                          <span className="text-rose-600">blocked in lower-env</span>
                        )}
                      </span>
                    </button>
                  ))
                )}
              </div>
            )}

            {/* Floating 19-Filter Picker */}
            {isFilterPickerVisible && (
              <div
                ref={filterPickerRef}
                id={filterPickerId}
                role="region"
                aria-label="Liquid filter picker"
                className="absolute left-0 right-0 z-20 mt-1 max-h-72 overflow-y-auto rounded-lg border border-outline bg-white p-2.5 shadow-lg"
              >
                <div className="mb-2 flex items-center gap-2">
                  <input
                    ref={filterSearchInputRef}
                    type="text"
                    value={filterQuery}
                    onChange={(e) => setFilterQuery(e.target.value)}
                    placeholder="Filter 19 Liquid string filters..."
                    aria-label="Search Liquid filters"
                    className="w-full rounded-md border border-outline px-2.5 py-1 text-xs text-ink focus:border-emerald-500 focus:outline-hidden"
                  />
                  <button
                    type="button"
                    onClick={closeFilterPicker}
                    className="rounded p-1 text-ink-muted hover:bg-surface-subtle"
                    aria-label="Close filter picker"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
                {filteredLiquidFilters.length === 0 ? (
                  <div className="flex flex-col items-center gap-2 py-4 text-center">
                    <p className="text-xs text-ink-muted">
                      No filters match &ldquo;{filterQuery.trim()}&rdquo;.
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        setFilterQuery('');
                        filterSearchInputRef.current?.focus();
                      }}
                      className="rounded-md border border-outline bg-white px-2.5 py-1 text-xs font-medium text-ink transition-colors hover:bg-surface-subtle"
                    >
                      Clear search
                    </button>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {FILTER_CATEGORIES.map((category) => {
                      const items = filteredLiquidFilters.filter((f) => f.category === category);
                      if (items.length === 0) return null;
                      return (
                        <div key={category}>
                          <p className="mb-1 px-1 text-[10px] font-semibold uppercase tracking-wider text-ink-muted">
                            {category}
                          </p>
                          <div className="space-y-0.5">
                            {items.map((f) => (
                              <button
                                key={f.name}
                                type="button"
                                onClick={() => insertLiquidFilter(f)}
                                className="flex w-full items-start justify-between gap-2 rounded-md px-2 py-1.5 text-left hover:bg-surface-subtle"
                              >
                                <div className="min-w-0">
                                  <p className="font-mono text-xs font-medium text-ink">
                                    {f.signature}
                                  </p>
                                  <p className="text-[11px] text-ink-muted">{f.description}</p>
                                </div>
                                <span className="shrink-0 rounded bg-emerald-50 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700">
                                  Insert
                                </span>
                              </button>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          <p id={helperTextId} className="text-[11px] text-ink-muted">
            Type <code className="rounded bg-surface-subtle px-1 py-0.5 font-mono">{'{{'}</code> to
            autocomplete transformed sibling columns. Control tags (
            <code className="rounded bg-surface-subtle px-1 py-0.5 font-mono">{'{% ... %}'}</code>)
            are disallowed.
          </p>

          {/* Inline Validation Banner */}
          <LiveStatusRegion
            message={validBannerMessage}
            tone="success"
            variant="banner"
            fallbackToMainContent={false}
          />
          {!validation.valid && (
            <div
              id={validationErrorId}
              role="alert"
              className="space-y-1 rounded-md border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-800"
            >
              {validation.errors.map((err, i) => (
                <div key={i} className="flex items-start gap-2">
                  <CircleExclamationPoint
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600"
                    aria-hidden="true"
                  />
                  <span>{err}</span>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Section 2: Sibling Dependencies (Evaluation Order) */}
        <section aria-labelledby="tpl-deps-heading" className="space-y-2.5">
          <div className="flex items-center justify-between">
            <h3
              id="tpl-deps-heading"
              className="text-xs font-semibold uppercase tracking-wide text-ink-muted"
            >
              Sibling Dependencies (Evaluation Order)
            </h3>
            <span
              className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                validation.valid ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'
              }`}
            >
              {validation.valid ? 'Dependencies valid' : 'Invalid dependencies'}
            </span>
          </div>

          {validation.dependencyChips.length === 0 ? (
            <div className="rounded-lg border border-dashed border-outline bg-surface-subtle/40 px-3.5 py-2.5 text-xs text-ink-muted">
              No sibling dependencies — evaluates as a static literal template.
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-outline bg-surface-subtle/40 p-3">
              {validation.dependencyChips.map((chip) => (
                <div key={chip.column} className="flex items-center gap-1.5">
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-outline bg-white px-2 py-1 text-xs shadow-2xs">
                    <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-surface-subtle font-mono text-[10px] font-semibold text-ink-muted">
                      {chip.step}
                    </span>
                    <span className="font-mono font-medium text-ink">{chip.column}</span>
                    <span className="rounded bg-surface-subtle px-1 py-0.5 font-mono text-[10px] text-ink-muted">
                      {formatColumnActionLabel(chip.action)}
                    </span>
                  </span>
                  <ArrowRight className="h-3.5 w-3.5 text-ink-muted" aria-hidden="true" />
                </div>
              ))}
              <span className="inline-flex items-center gap-1.5 rounded-md border border-emerald-300 bg-emerald-50 px-2 py-1 text-xs font-medium text-emerald-800">
                <span className="font-mono">{columnRule.column}</span>
                <span className="rounded bg-emerald-100 px-1 py-0.5 font-mono text-[10px] text-emerald-700">
                  {formatColumnActionLabel('template')}
                </span>
              </span>
            </div>
          )}
        </section>

        {/* Section 3: Null Handling */}
        <section aria-labelledby="tpl-nulls-heading" className="space-y-3">
          <h3
            id="tpl-nulls-heading"
            className="text-xs font-semibold uppercase tracking-wide text-ink-muted"
          >
            Null Handling
          </h3>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label htmlFor="template-on-null-ref" className="block text-xs font-medium text-ink">
                On Null Reference
              </label>
              <select
                id="template-on-null-ref"
                disabled={!editable}
                value={onNullRef}
                onChange={(e) => setOnNullRef(e.target.value as NullReferenceBehavior)}
                className="w-full rounded-md border border-outline bg-white px-2.5 py-1.5 text-xs text-ink focus:border-emerald-500 focus:outline-hidden disabled:opacity-50"
              >
                <option value="empty">Substitute empty string (&quot;&quot;)</option>
                <option value="propagate_null">Propagate NULL</option>
              </select>
            </div>
            <div className="flex items-start gap-2.5 rounded-md border border-outline bg-surface-subtle/40 px-3 py-2">
              <input
                id="template-preserve-nulls"
                type="checkbox"
                disabled={!editable}
                checked={preserveNulls}
                onChange={(e) => setPreserveNulls(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-outline text-emerald-600 focus:ring-emerald-500"
              />
              <label htmlFor="template-preserve-nulls" className="space-y-0.5 text-xs">
                <span className="block font-medium text-ink">Preserve source NULLs</span>
                <span className="block text-[11px] text-ink-muted">
                  Keep existing NULL cells as NULL without evaluating the template.
                </span>
              </label>
            </div>
          </div>
        </section>

        {/* Section 4: Live Row-Aligned Preview */}
        <section aria-labelledby="tpl-preview-heading" className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <h3
              id="tpl-preview-heading"
              className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-ink-muted"
            >
              <Eye className="h-3.5 w-3.5 text-ink-muted" aria-hidden="true" />
              Live Row-Aligned Preview
            </h3>
            <div className="flex items-center gap-2">
              {isPreviewStale && (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-ink-muted">
                  <RefreshCw className="h-3 w-3 animate-spin" aria-hidden="true" />
                  Updating preview…
                </span>
              )}
              {canPreview && (
                <OutlinedButton
                  type="button"
                  size="sm"
                  disabled={!validation.valid}
                  pending={isPreviewFetching}
                  onClick={triggerManualPreview}
                >
                  <RefreshCw
                    className={`h-3 w-3 ${isPreviewFetching ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  Refresh
                </OutlinedButton>
              )}
            </div>
          </div>

          <LiveStatusRegion
            message={previewStatusMessage}
            tone="info"
            variant="inline"
            icon={null}
            className="sr-only"
            fallbackToMainContent={false}
          />

          {!canPreview ? (
            <p className="rounded-lg border border-outline bg-surface-subtle/40 px-3 py-2.5 text-xs text-ink-muted">
              Preview permission is required to inspect row-aligned sample outputs.
            </p>
          ) : !validation.valid ? (
            <p className="rounded-lg border border-outline bg-surface-subtle/40 px-3 py-2.5 text-xs text-ink-muted">
              Fix template validation errors above to generate a live row-aligned preview.
            </p>
          ) : previewError !== null ? (
            <div
              role="alert"
              className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700"
            >
              Preview unavailable: {previewError}
            </div>
          ) : (
            <ScrollableRegion
              axis="x"
              ariaLabel="Live row-aligned template preview"
              className="rounded-lg border border-outline"
            >
              <table
                aria-busy={isPreviewUpdating ? true : undefined}
                className="w-full border-collapse text-left text-xs"
              >
                <thead>
                  <tr className="border-b border-outline bg-surface-subtle/70 text-[11px] font-semibold text-ink-muted">
                    <th scope="col" className="px-2.5 py-2 font-mono">
                      #
                    </th>
                    {previewSiblingCols.map((colName) => (
                      <th key={colName} scope="col" className="px-2.5 py-2 font-mono">
                        {colName}
                      </th>
                    ))}
                    <th scope="col" className="px-2.5 py-2 text-emerald-700">
                      Protected Output
                    </th>
                  </tr>
                </thead>
                <tbody
                  className={`divide-y divide-outline bg-white transition-opacity ${
                    isPreviewStale ? 'opacity-60' : ''
                  }`}
                >
                  {isPreviewUpdating && previewRows.length === 0 ? (
                    <tr>
                      <td
                        colSpan={previewSiblingCols.length + 2}
                        className="px-3 py-4 text-center text-ink-muted"
                      >
                        Evaluating row-aligned preview…
                      </td>
                    </tr>
                  ) : previewRows.length === 0 ? (
                    <tr>
                      <td
                        colSpan={previewSiblingCols.length + 2}
                        className="px-3 py-4 text-center text-ink-muted"
                      >
                        No sample rows returned.
                      </td>
                    </tr>
                  ) : (
                    previewRows.slice(0, 5).map((row) => {
                      const hasOutCell = Object.hasOwn(row.cells, columnRule.column);
                      const outVal = hasOutCell
                        ? (row.cells[columnRule.column]?.output ?? null)
                        : null;
                      return (
                        <tr key={row.row_index} className="hover:bg-surface-subtle/30">
                          <td className="px-2.5 py-2 font-mono text-[11px] text-ink-muted">
                            {row.row_index + 1}
                          </td>
                          {previewSiblingCols.map((colName) => {
                            const hasSibCell = Object.hasOwn(row.cells, colName);
                            const sibVal = hasSibCell ? (row.cells[colName]?.output ?? null) : null;
                            return (
                              <td key={colName} className="px-2.5 py-2 font-mono text-ink-muted">
                                {!hasSibCell ? (
                                  <span className="rounded bg-surface-subtle/60 px-1.5 py-0.5 text-[10px] text-ink-muted">
                                    Pending…
                                  </span>
                                ) : sibVal === null ? (
                                  <span className="rounded bg-surface-subtle px-1 py-0.5 text-[10px] italic">
                                    NULL
                                  </span>
                                ) : (
                                  sibVal
                                )}
                              </td>
                            );
                          })}
                          <td className="px-2.5 py-2 font-mono font-medium text-emerald-700">
                            {!hasOutCell ? (
                              <span className="rounded bg-surface-subtle/60 px-1.5 py-0.5 text-[10px] font-normal text-ink-muted">
                                Pending…
                              </span>
                            ) : outVal === null ? (
                              <span className="rounded bg-surface-subtle px-1.5 py-0.5 text-[10px] italic text-ink-muted">
                                NULL
                              </span>
                            ) : (
                              outVal
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </ScrollableRegion>
          )}

          {/* Privacy notice */}
          <div className="flex items-start gap-2 rounded-md border border-outline bg-surface-subtle/50 px-3 py-2 text-[11px] text-ink-muted">
            <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-muted" aria-hidden="true" />
            <span>
              Preview uses ephemeral keys and evaluates referenced siblings first in dependency order.
              Source PHI/PII is never written.
            </span>
          </div>
        </section>
      </SlideOverDrawer>

      <UnsavedChangesDialog
        open={isUnsavedDialogVisible}
        title="Unsaved template changes"
        description={
          <>
            You have unapplied changes to <span className="font-mono">{columnRule.column}</span>.
            Stay to keep editing, discard your changes, or apply and close.
          </>
        }
        discardLabel="Discard changes"
        saveLabel="Apply and close"
        canSave={validation.valid}
        saveDisabledReason={saveDisabledReason}
        saving={false}
        saveError={null}
        returnFocusRef={textareaRef}
        onStay={handleStayInEditor}
        onDiscard={handleDiscardAndClose}
        onSaveAndContinue={handleApply}
      />
    </>
  );
}
