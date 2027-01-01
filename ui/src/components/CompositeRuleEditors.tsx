import { useId, useMemo, useRef, useState, type RefObject } from 'react';
import {
  ArrowUpRight,
  CircleCheck,
  Info,
  Plus,
  Trash,
  TriangleExclamationPoint,
} from 'lucide-react';
import type {
  ClassificationLabel,
  ColumnAction,
  CsvDefaultRuleParam,
  CsvIndexRuleParam,
  JsonColumnSchema,
  NoMatchFallback,
  ParseErrorFallback,
  PathRuleParam,
  PolicyEnvironment,
  RegexCaptureGroupParam,
  RegexRuleParam,
  SecretRef,
  TransformParams,
} from '../api/types';
import type { PathRuleDiffEntry } from '../lib/policyDiff';
import {
  actionRequiresKeyName,
  actionSupportsKeyName,
  allowedLowerEnvLeafActions,
  allowedRegexGroupActions,
  defaultCsvIndexRule,
  defaultCsvIndexRules,
  defaultPathRuleForAction,
  defaultPathRulesForAction,
  defaultRegexCaptureGroup,
  defaultRegexRules,
  formatNoMatchFallback,
  inspectRegexPattern,
  COMPOSITE_LEAF_ACTIONS,
  isCompositeLeafActionSupported,
  isLowerEnvLeafActionBlocked,
  MAX_CSV_FIELD_INDEX,
  MAX_PATH_RULES,
  NO_MATCH_FALLBACKS,
  pickPriorityDiscoveredJsonPath,
  validateCompositeLeafRule,
  validateCsvDelimiter,
  validateCsvMaskParams,
  validateCsvQuoteChar,
  type PolicyColumnContext,
} from '../lib/transformParams';
import { useListRemovalFocus, useListReorderFocus } from '../lib/useDismissFocusRestore';
import {
  CompositeLeafSubRuleControls,
  ParseErrorFallbackField,
  patchLeafSubRule,
  reorderListItem,
} from './CompositeSubRuleControls';
import {
  Checkbox,
  focusFieldById,
  FormField,
  OutlinedButton,
  ReorderButtons,
  Select,
  TextInput,
} from './FormControls';
import { KeyReferenceField, LeafTransformParamsEditor } from './LeafTransformParamsEditor';
import type { PickerQueryStatus } from './PickerQueryState';

const CSV_CUSTOM_SENTINEL = '__custom__';

const CSV_DELIMITER_PRESETS = [
  { value: ',', label: 'Comma (,)' },
  { value: '\t', label: 'Tab (TAB)' },
  { value: '|', label: 'Pipe (|)' },
  { value: ';', label: 'Semicolon (;)' },
] as const;

const CSV_QUOTE_PRESETS = [
  { value: '"', label: 'Double quote (")' },
  { value: "'", label: "Single quote (')" },
  { value: '', label: 'Disabled (no quoting)' },
] as const;

const CSV_DELIMITER_PRESET_VALUES = new Set<string>(CSV_DELIMITER_PRESETS.map((p) => p.value));
const CSV_QUOTE_PRESET_VALUES = new Set<string>(CSV_QUOTE_PRESETS.map((p) => p.value));

function isLowerEnvSensitiveColumn(
  environment: PolicyEnvironment,
  classification: ClassificationLabel | null | undefined,
): boolean {
  return (
    environment === 'lower-env' &&
    (classification === 'phi.direct' ||
      classification === 'free_text_possible_phi' ||
      classification === 'secret')
  );
}

// =============================================================================
// SemiStructuredPathRulesEditor (json_mask, xml_mask, html_mask)
// =============================================================================

export interface SemiStructuredPathRulesEditorProps {
  action: 'json_mask' | 'xml_mask' | 'html_mask';
  params: TransformParams | null | undefined;
  editable: boolean;
  environment: PolicyEnvironment;
  classification: ClassificationLabel | null | undefined;
  maxKeepLast: number;
  isLowerEnvPhiDirect: boolean;
  tokenizationKeys: readonly SecretRef[];
  canReadKeys: boolean;
  keysQueryStatus?: PickerQueryStatus;
  draftSourceKey: string;
  onChange: (nextParams: TransformParams) => void;
  compact?: boolean;
  testId?: string;
  jsonColumnSchema?: JsonColumnSchema | null;
  onOpenDocumentView?: () => void;
  openDocumentViewButtonRef?: RefObject<HTMLButtonElement | null>;
  pendingPathDiffs?: readonly PathRuleDiffEntry[];
  fallbackFocusRefs?: ReadonlyArray<RefObject<HTMLElement | null>>;
}

export function SemiStructuredPathRulesEditor({
  action,
  params,
  editable,
  environment,
  classification,
  maxKeepLast,
  isLowerEnvPhiDirect,
  tokenizationKeys,
  canReadKeys,
  keysQueryStatus,
  draftSourceKey,
  onChange,
  compact = false,
  testId = 'semi-structured-path-rules',
  jsonColumnSchema = null,
  onOpenDocumentView,
  openDocumentViewButtonRef,
  pendingPathDiffs = [],
  fallbackFocusRefs,
}: SemiStructuredPathRulesEditorProps) {
  const pathRuleIdPrefix = useId();
  const addPathRuleButtonRef = useRef<HTMLButtonElement | null>(null);

  const columnContext: PolicyColumnContext = useMemo(
    () => ({ environment, classification: classification ?? null }),
    [environment, classification],
  );
  const isLowerEnvSensitive = isLowerEnvSensitiveColumn(environment, classification);
  const isLowerEnvSecret = environment === 'lower-env' && classification === 'secret';

  const allowedLowerEnvLeafActionSet = useMemo(
    () => new Set(allowedLowerEnvLeafActions(columnContext)),
    [columnContext],
  );

  const pathRulesParam = params?.path_rules;
  const currentPathRules: PathRuleParam[] = useMemo(
    () =>
      pathRulesParam && pathRulesParam.length > 0
        ? pathRulesParam
        : defaultPathRulesForAction(
            action,
            columnContext,
            action === 'json_mask' ? jsonColumnSchema : undefined,
          ),
    [pathRulesParam, action, columnContext, jsonColumnSchema],
  );
  const currentParseErrorFallback: ParseErrorFallback = params?.on_parse_error ?? 'null';

  const isAtMaxPathRules = currentPathRules.length >= MAX_PATH_RULES;
  const exceedsMaxPathRules = currentPathRules.length > MAX_PATH_RULES;

  const { armRemovalFocus: armPathRuleRemovalFocus, getItemRef: getPathRuleDeleteBtnRef } =
    useListRemovalFocus({
      itemCount: currentPathRules.length,
      fallbackRef: addPathRuleButtonRef,
      fallbackRefs: fallbackFocusRefs,
      fallbackToMainContent: false,
    });
  const pathRuleReorderFocus = useListReorderFocus({
    fallbackRef: addPathRuleButtonRef,
    fallbackRefs: fallbackFocusRefs,
    fallbackToMainContent: false,
  });

  const updateSemiStructuredParams = (
    nextRules: PathRuleParam[],
    nextFallback: ParseErrorFallback = currentParseErrorFallback,
  ) => {
    onChange({
      path_rules: nextRules,
      on_parse_error: nextFallback,
    });
  };

  const handleAddPathRule = () => {
    if (currentPathRules.length >= MAX_PATH_RULES) return;
    const defaultPath =
      action === 'json_mask'
        ? (pickPriorityDiscoveredJsonPath(
            jsonColumnSchema,
            new Set(currentPathRules.map((rule) => rule.path)),
          ) ?? '$.patient.name')
        : action === 'html_mask'
          ? '//span/@data-mrn'
          : '/record/patient/name';
    updateSemiStructuredParams([
      ...currentPathRules,
      defaultPathRuleForAction(
        action,
        defaultPath,
        columnContext,
        action === 'json_mask' ? jsonColumnSchema : undefined,
      ),
    ]);
  };

  const handleUpdatePathRule = (index: number, patch: Partial<PathRuleParam>) => {
    const next = currentPathRules.map((rule, i) =>
      i === index ? patchLeafSubRule(rule, patch, columnContext) : rule,
    );
    updateSemiStructuredParams(next);
  };

  const handleMovePathRule = (index: number, delta: -1 | 1) => {
    const next = reorderListItem(currentPathRules, index, delta);
    if (!next) return;
    updateSemiStructuredParams(next);
  };

  const handleDeletePathRule = (index: number) => {
    if (currentPathRules.length <= 1) return;
    armPathRuleRemovalFocus(index);
    const next = currentPathRules.filter((_, i) => i !== index);
    updateSemiStructuredParams(next);
  };

  const cardSurfaceClass = compact
    ? 'rounded-lg border border-slate-200 bg-white p-2.5 space-y-2'
    : 'rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-2.5';

  return (
    <div data-testid={testId} className={compact ? 'space-y-3' : 'space-y-4'}>
      {/* Path Rules Header */}
      <div className={compact ? 'space-y-1.5' : 'space-y-2'}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-600">
              Path rules
            </span>
            <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700">
              {currentPathRules.length} {currentPathRules.length === 1 ? 'rule' : 'rules'}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            {!compact && action === 'json_mask' && onOpenDocumentView && (
              <OutlinedButton
                ref={openDocumentViewButtonRef}
                type="button"
                data-testid="open-document-view-button"
                onClick={onOpenDocumentView}
                size="sm"
              >
                <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                Document View
              </OutlinedButton>
            )}
            {editable && (
              <OutlinedButton
                ref={addPathRuleButtonRef}
                type="button"
                data-testid="add-path-rule-button"
                disabled={isAtMaxPathRules}
                disabledReason={
                  isAtMaxPathRules ? `Maximum of ${MAX_PATH_RULES} path rules reached` : undefined
                }
                onClick={handleAddPathRule}
                size="sm"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                {compact ? 'Add path' : 'Add rule'}
              </OutlinedButton>
            )}
          </div>
        </div>
        {!compact && (
          <p className="text-[11px] text-slate-500">
            Evaluated in order using{' '}
            {action === 'json_mask'
              ? 'JSONPath (e.g. $.patient.ssn)'
              : action === 'html_mask'
                ? 'lenient HTML5 XPath (e.g. //span/@data-mrn; supports void tags, boolean/unquoted attrs, case-insensitive matching)'
                : 'XPath (e.g. /record/patient/ssn)'}
            . Nested composite rules are not allowed.
          </p>
        )}
        {isLowerEnvSensitive && (
          <p
            data-testid="semi-structured-lower-env-guardrail"
            className="text-[11px] text-slate-500"
          >
            In <span className="font-mono">lower-env</span>,{' '}
            <span className="font-mono">{classification}</span> columns block{' '}
            {isLowerEnvSecret
              ? 'keep, cast, redact, generalize, and noise leaf actions.'
              : 'keep, cast, generalize, and noise leaf actions (redact keep_last is capped at 4).'}
          </p>
        )}
        {isAtMaxPathRules && (
          <p
            role={exceedsMaxPathRules ? 'alert' : undefined}
            data-testid="path-rules-limit-notice"
            className={
              exceedsMaxPathRules ? 'text-[11px] text-rose-700' : 'text-[11px] text-slate-500'
            }
          >
            {exceedsMaxPathRules
              ? `Too many path rules (${currentPathRules.length}/${MAX_PATH_RULES}). Remove rules before saving.`
              : `Maximum of ${MAX_PATH_RULES} path rules reached.`}
          </p>
        )}
      </div>

      {/* Ordered Path Rule Cards */}
      <div className={compact ? 'space-y-2' : 'space-y-2.5'}>
        {currentPathRules.map((sub, idx) => {
          const trimmedPath = sub.path.trim();
          const pathSyntaxHint =
            trimmedPath.length === 0
              ? 'Path expression is required.'
              : action === 'json_mask' && !trimmedPath.startsWith('$')
                ? 'JSONPath must start with `$`.'
                : (action === 'xml_mask' || action === 'html_mask') && !trimmedPath.startsWith('/')
                  ? 'XPath must start with `/`.'
                  : null;

          const pathRuleLabel = trimmedPath ? `path rule ${trimmedPath}` : `path rule ${idx + 1}`;
          const pathDeleteRef = getPathRuleDeleteBtnRef(idx);
          const pathFallbackRef = pathRuleReorderFocus.getItemFallbackRef(idx);
          const setPathDeleteBtnRef = (node: HTMLButtonElement | null) => {
            pathDeleteRef(node);
            pathFallbackRef(node);
          };
          const isLeafActionBlocked = isLowerEnvLeafActionBlocked(sub.action, columnContext);
          const leafActionBlockedId = `${pathRuleIdPrefix}-${idx}-blocked-action`;

          return (
            <div
              key={`path-rule-${idx}`}
              data-testid={`path-rule-${idx}`}
              className={cardSurfaceClass}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-700">
                  #{idx + 1}
                </span>
                {editable && (
                  <div className="flex items-center gap-1">
                    <ReorderButtons
                      index={idx}
                      totalCount={currentPathRules.length}
                      moveUpLabel={`Move path rule ${idx + 1} up`}
                      moveDownLabel={`Move path rule ${idx + 1} down`}
                      itemLabel={pathRuleLabel}
                      onMove={(delta) => handleMovePathRule(idx, delta)}
                      reorderFocus={pathRuleReorderFocus}
                      variant="ghost"
                    />
                    <button
                      ref={setPathDeleteBtnRef}
                      type="button"
                      aria-label={`Delete path rule ${idx + 1}`}
                      disabled={currentPathRules.length <= 1}
                      onClick={() => handleDeletePathRule(idx)}
                      className="rounded p-1 text-slate-500 hover:bg-rose-50 hover:text-rose-700 disabled:opacity-35"
                    >
                      <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                )}
              </div>

              <FormField
                id={`${pathRuleIdPrefix}-${idx}`}
                label={action === 'json_mask' ? 'JSONPath expression' : 'XPath expression'}
                labelClassName="text-[11px]"
                error={pathSyntaxHint}
                errorLive="polite"
                className="space-y-1"
              >
                {(controlProps) => (
                  <TextInput
                    {...controlProps}
                    disabled={!editable}
                    value={sub.path}
                    placeholder={
                      action === 'json_mask'
                        ? '$.patient.ssn'
                        : action === 'html_mask'
                          ? '//span/@data-mrn'
                          : '/record/patient/ssn'
                    }
                    onChange={(e) => handleUpdatePathRule(idx, { path: e.target.value })}
                    className="w-full rounded-md bg-white px-2.5 py-1.5 font-mono text-xs"
                  />
                )}
              </FormField>

              <CompositeLeafSubRuleControls
                action={sub.action}
                keyName={sub.key_name}
                transformParams={sub.transform_params}
                classification={classification}
                allowedLowerEnvLeafActionSet={allowedLowerEnvLeafActionSet}
                isLeafActionBlocked={isLeafActionBlocked}
                blockedActionWarningId={leafActionBlockedId}
                blockedActionWarningTestId={`path-rule-${idx}-blocked-action-warning`}
                tokenizationKeys={tokenizationKeys}
                canReadKeys={canReadKeys}
                keysQueryStatus={keysQueryStatus}
                editable={editable}
                maxKeepLast={maxKeepLast}
                isLowerEnvPhiDirect={isLowerEnvPhiDirect}
                environment={environment}
                draftSourceKey={`${draftSourceKey}:path-${idx}`}
                onChange={(patch) => handleUpdatePathRule(idx, patch)}
              />
            </div>
          );
        })}
      </div>

      {/* Pending Path Diff Preview (top-level only) */}
      {!compact && pendingPathDiffs.length > 0 && (
        <section
          aria-label="Pending path diff preview"
          data-testid="pending-path-diff-preview"
          className="rounded-lg border border-slate-200 bg-white p-3 space-y-2"
        >
          <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            Pending path diff preview
          </h3>
          <div className="divide-y divide-slate-100 text-xs">
            {pendingPathDiffs.map((pd) => (
              <div
                key={`${pd.changeType}-${pd.path}`}
                className="flex flex-wrap items-center justify-between gap-2 py-1.5 first:pt-0 last:pb-0"
              >
                <span className="font-mono text-[11px] font-medium text-slate-700">{pd.path}</span>
                <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                  {pd.before !== null && (
                    <span className="rounded border border-rose-200/70 bg-rose-50 px-1.5 py-0.5 text-rose-700">
                      {pd.before}
                    </span>
                  )}
                  {pd.before !== null && pd.after !== null && (
                    <span className="text-slate-400" aria-hidden="true">
                      →
                    </span>
                  )}
                  {pd.after !== null && (
                    <span className="rounded border border-emerald-200/70 bg-emerald-50 px-1.5 py-0.5 text-emerald-700">
                      {pd.after}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Parse Error Fallback Selector */}
      <ParseErrorFallbackField
        value={currentParseErrorFallback}
        editable={editable}
        isLowerEnvSensitive={isLowerEnvSensitive}
        isLowerEnvSecret={isLowerEnvSecret}
        testId="parse-error-fallback-select"
        onChange={(nextFallback) => updateSemiStructuredParams(currentPathRules, nextFallback)}
      />
    </div>
  );
}

// =============================================================================
// CsvMaskRulesEditor (csv_mask) + useCsvMaskEditorState
// =============================================================================

export interface UseCsvMaskEditorStateOptions {
  active: boolean;
  params: TransformParams | null | undefined;
  scopeKey: string;
  draftScopeKey: string;
  columnContext: PolicyColumnContext;
}

export function useCsvMaskEditorState({
  active,
  params,
  scopeKey,
  draftScopeKey,
  columnContext,
}: UseCsvMaskEditorStateOptions) {
  const csvRuleIdPrefix = useId();
  const addCsvRuleButtonRef = useRef<HTMLButtonElement | null>(null);

  const csvIndexRulesParam = params?.index_rules;
  const csvDefaultRuleParam = params?.default_rule ?? null;
  const currentCsvDelimiter = params?.delimiter ?? ',';
  const currentCsvQuoteChar =
    params?.quote_char === undefined || params?.quote_char === null ? '"' : params.quote_char;
  const currentCsvPreserveQuotes = params?.preserve_quotes ?? true;
  const currentParseErrorFallback: ParseErrorFallback = params?.on_parse_error ?? 'null';

  const [customCsvDelimiterScope, setCustomCsvDelimiterScope] = useState<string | null>(null);
  const [customCsvQuoteScope, setCustomCsvQuoteScope] = useState<string | null>(null);
  const [csvDelimiterDraft, setCsvDelimiterDraft] = useState<{
    scope: string;
    value: string;
  } | null>(null);
  const [csvQuoteDraft, setCsvQuoteDraft] = useState<{
    scope: string;
    value: string;
  } | null>(null);

  const activeCsvDelimiterDraft =
    active && csvDelimiterDraft && csvDelimiterDraft.scope === draftScopeKey
      ? csvDelimiterDraft.value
      : null;
  const activeCsvQuoteDraft =
    active && csvQuoteDraft && csvQuoteDraft.scope === draftScopeKey ? csvQuoteDraft.value : null;

  const effectiveCsvDelimiter = activeCsvDelimiterDraft ?? currentCsvDelimiter;
  const effectiveCsvQuoteChar = activeCsvQuoteDraft ?? currentCsvQuoteChar;

  const isCustomCsvDelimiter =
    customCsvDelimiterScope === scopeKey ||
    activeCsvDelimiterDraft !== null ||
    !CSV_DELIMITER_PRESET_VALUES.has(currentCsvDelimiter);
  const isCustomCsvQuote =
    customCsvQuoteScope === scopeKey ||
    activeCsvQuoteDraft !== null ||
    !CSV_QUOTE_PRESET_VALUES.has(currentCsvQuoteChar);

  const csvDelimiterSelectValue = isCustomCsvDelimiter ? CSV_CUSTOM_SENTINEL : currentCsvDelimiter;
  const csvQuoteSelectValue = isCustomCsvQuote ? CSV_CUSTOM_SENTINEL : currentCsvQuoteChar;
  const isCsvQuotingDisabled = effectiveCsvQuoteChar === '' && activeCsvQuoteDraft === null;

  const currentCsvIndexRules: CsvIndexRuleParam[] = useMemo(
    () =>
      active && csvIndexRulesParam && csvIndexRulesParam.length > 0
        ? csvIndexRulesParam
        : active && !csvDefaultRuleParam
          ? defaultCsvIndexRules(columnContext)
          : (csvIndexRulesParam ?? []),
    [active, csvIndexRulesParam, csvDefaultRuleParam, columnContext],
  );
  const currentCsvDefaultRule: CsvDefaultRuleParam | null = active ? csvDefaultRuleParam : null;

  const csvValidation = useMemo(() => {
    if (!active) return null;
    return validateCsvMaskParams({
      ...params,
      delimiter: effectiveCsvDelimiter,
      quote_char: effectiveCsvQuoteChar,
      index_rules: currentCsvIndexRules,
      default_rule: currentCsvDefaultRule,
    });
  }, [
    active,
    params,
    effectiveCsvDelimiter,
    effectiveCsvQuoteChar,
    currentCsvIndexRules,
    currentCsvDefaultRule,
  ]);

  const csvDelimiterError = csvValidation?.delimiterError ?? null;
  const csvQuoteError =
    active && activeCsvQuoteDraft === ''
      ? 'Must be a single non-control character.'
      : (csvValidation?.quoteError ?? null);
  const unsupportedCsvIndexRule = active
    ? currentCsvIndexRules.find((rule) => !isCompositeLeafActionSupported(rule.action))
    : undefined;
  const unsupportedCsvDefaultRule =
    active && currentCsvDefaultRule && !isCompositeLeafActionSupported(currentCsvDefaultRule.action)
      ? currentCsvDefaultRule
      : null;
  const unsupportedCsvActionError = unsupportedCsvIndexRule
    ? `CSV index rule action "${unsupportedCsvIndexRule.action}" is not supported inside csv_mask. Replace it before saving.`
    : unsupportedCsvDefaultRule
      ? `CSV default rule action "${unsupportedCsvDefaultRule.action}" is not supported inside csv_mask. Replace it before saving.`
      : null;
  const csvMaskError =
    csvDelimiterError ??
    csvQuoteError ??
    (csvValidation?.firstInvalidIndexPos !== null &&
    csvValidation?.firstInvalidIndexPos !== undefined
      ? (csvValidation.indexErrors[csvValidation.firstInvalidIndexPos] ?? null)
      : null) ??
    csvValidation?.rulesError ??
    unsupportedCsvActionError ??
    null;
  const hasInvalidCsvMask = active && csvMaskError !== null;

  const clearCsvDrafts = () => {
    setCsvDelimiterDraft(null);
    setCsvQuoteDraft(null);
  };

  const focusFirstInvalidCsvMaskInput = () => {
    if (csvDelimiterError) {
      focusFieldById(
        isCustomCsvDelimiter
          ? `${csvRuleIdPrefix}-delimiter-custom`
          : `${csvRuleIdPrefix}-delimiter`,
      );
      return;
    }
    if (csvQuoteError) {
      focusFieldById(
        isCustomCsvQuote ? `${csvRuleIdPrefix}-quote-custom` : `${csvRuleIdPrefix}-quote`,
      );
      return;
    }
    if (
      csvValidation?.firstInvalidIndexPos !== null &&
      csvValidation?.firstInvalidIndexPos !== undefined
    ) {
      focusFieldById(`${csvRuleIdPrefix}-${csvValidation.firstInvalidIndexPos}-index`);
      return;
    }
    addCsvRuleButtonRef.current?.focus();
  };

  return {
    csvRuleIdPrefix,
    addCsvRuleButtonRef,
    scopeKey,
    draftScopeKey,
    currentCsvDelimiter,
    currentCsvQuoteChar,
    currentCsvPreserveQuotes,
    currentParseErrorFallback,
    activeCsvDelimiterDraft,
    activeCsvQuoteDraft,
    effectiveCsvDelimiter,
    effectiveCsvQuoteChar,
    isCustomCsvDelimiter,
    isCustomCsvQuote,
    csvDelimiterSelectValue,
    csvQuoteSelectValue,
    isCsvQuotingDisabled,
    currentCsvIndexRules,
    currentCsvDefaultRule,
    csvValidation,
    csvDelimiterError,
    csvQuoteError,
    csvMaskError,
    hasInvalidCsvMask,
    setCustomCsvDelimiterScope,
    setCustomCsvQuoteScope,
    setCsvDelimiterDraft,
    setCsvQuoteDraft,
    clearCsvDrafts,
    focusFirstInvalidCsvMaskInput,
  };
}

type CsvMaskEditorState = ReturnType<typeof useCsvMaskEditorState>;

export interface CsvMaskRulesEditorProps {
  params: TransformParams | null | undefined;
  editable: boolean;
  environment: PolicyEnvironment;
  classification: ClassificationLabel | null | undefined;
  maxKeepLast: number;
  isLowerEnvPhiDirect: boolean;
  tokenizationKeys: readonly SecretRef[];
  canReadKeys: boolean;
  keysQueryStatus?: PickerQueryStatus;
  draftSourceKey: string;
  onChange: (nextParams: TransformParams) => void;
  compact?: boolean;
  testId?: string;
  externalState?: CsvMaskEditorState;
  fallbackFocusRefs?: ReadonlyArray<RefObject<HTMLElement | null>>;
}

export function CsvMaskRulesEditor({
  params,
  editable,
  environment,
  classification,
  maxKeepLast,
  isLowerEnvPhiDirect,
  tokenizationKeys,
  canReadKeys,
  keysQueryStatus,
  draftSourceKey,
  onChange,
  compact = false,
  testId = 'csv-mask-rules',
  externalState,
  fallbackFocusRefs,
}: CsvMaskRulesEditorProps) {
  const columnContext: PolicyColumnContext = useMemo(
    () => ({ environment, classification: classification ?? null }),
    [environment, classification],
  );
  const isLowerEnvSensitive = isLowerEnvSensitiveColumn(environment, classification);
  const isLowerEnvSecret = environment === 'lower-env' && classification === 'secret';

  const allowedLowerEnvLeafActionSet = useMemo(
    () => new Set(allowedLowerEnvLeafActions(columnContext)),
    [columnContext],
  );

  const internalState = useCsvMaskEditorState({
    active: !externalState,
    params,
    scopeKey: draftSourceKey,
    draftScopeKey: draftSourceKey,
    columnContext,
  });

  const state = externalState ?? internalState;
  const {
    csvRuleIdPrefix,
    addCsvRuleButtonRef,
    scopeKey: csvScopeKey,
    draftScopeKey: csvDraftScopeKey,
    currentCsvDelimiter,
    currentCsvQuoteChar,
    currentCsvPreserveQuotes,
    currentParseErrorFallback,
    activeCsvDelimiterDraft,
    activeCsvQuoteDraft,
    effectiveCsvDelimiter,
    effectiveCsvQuoteChar,
    isCustomCsvDelimiter,
    isCustomCsvQuote,
    csvDelimiterSelectValue,
    csvQuoteSelectValue,
    isCsvQuotingDisabled,
    currentCsvIndexRules,
    currentCsvDefaultRule,
    csvValidation,
    csvDelimiterError,
    csvQuoteError,
    setCustomCsvDelimiterScope,
    setCustomCsvQuoteScope,
    setCsvDelimiterDraft,
    setCsvQuoteDraft,
  } = state;

  const { armRemovalFocus: armCsvRuleRemovalFocus, getItemRef: getCsvRuleDeleteBtnRef } =
    useListRemovalFocus({
      itemCount: currentCsvIndexRules.length,
      fallbackRef: addCsvRuleButtonRef,
      fallbackRefs: fallbackFocusRefs,
      fallbackToMainContent: false,
    });
  const csvRuleReorderFocus = useListReorderFocus({
    fallbackRef: addCsvRuleButtonRef,
    fallbackRefs: fallbackFocusRefs,
    fallbackToMainContent: false,
  });

  const updateCsvMaskParams = (patch: Partial<TransformParams>) => {
    const nextDelimiter = patch.delimiter !== undefined ? patch.delimiter : currentCsvDelimiter;
    const nextQuoteChar = patch.quote_char !== undefined ? patch.quote_char : currentCsvQuoteChar;
    const nextPreserveQuotes =
      patch.preserve_quotes !== undefined ? patch.preserve_quotes : currentCsvPreserveQuotes;
    const nextIndexRules =
      patch.index_rules !== undefined ? patch.index_rules : currentCsvIndexRules;
    const nextDefaultRule =
      patch.default_rule !== undefined ? patch.default_rule : currentCsvDefaultRule;
    const nextFallback =
      patch.on_parse_error !== undefined ? patch.on_parse_error : currentParseErrorFallback;
    const next: TransformParams = {
      delimiter: nextDelimiter,
      quote_char: nextQuoteChar,
      preserve_quotes: nextPreserveQuotes,
      index_rules: nextIndexRules,
      on_parse_error: nextFallback,
    };
    if (nextDefaultRule) {
      next.default_rule = nextDefaultRule;
    }
    onChange(next);
  };

  const handleAddCsvIndexRule = () => {
    const usedIndices = new Set(currentCsvIndexRules.map((r) => r.index));
    let nextIndex = 0;
    while (usedIndices.has(nextIndex) && nextIndex < MAX_CSV_FIELD_INDEX - 1) {
      nextIndex += 1;
    }
    updateCsvMaskParams({
      index_rules: [...currentCsvIndexRules, defaultCsvIndexRule(nextIndex, columnContext)],
    });
  };

  const handleUpdateCsvIndexRule = (rulePos: number, patch: Partial<CsvIndexRuleParam>) => {
    const next = currentCsvIndexRules.map((rule, i) =>
      i === rulePos ? patchLeafSubRule(rule, patch, columnContext) : rule,
    );
    updateCsvMaskParams({ index_rules: next });
  };

  const handleMoveCsvIndexRule = (rulePos: number, delta: -1 | 1) => {
    const next = reorderListItem(currentCsvIndexRules, rulePos, delta);
    if (!next) return;
    updateCsvMaskParams({ index_rules: next });
  };

  const handleDeleteCsvIndexRule = (rulePos: number) => {
    if (currentCsvIndexRules.length <= 1 && !currentCsvDefaultRule) return;
    armCsvRuleRemovalFocus(rulePos);
    const next = currentCsvIndexRules.filter((_, i) => i !== rulePos);
    updateCsvMaskParams({ index_rules: next });
  };

  const handleUpdateCsvDefaultRule = (patch: Partial<CsvDefaultRuleParam> | null) => {
    if (patch === null) {
      updateCsvMaskParams({ default_rule: null });
      return;
    }
    const base: CsvDefaultRuleParam = currentCsvDefaultRule ?? {
      action: allowedLowerEnvLeafActions(columnContext)[0] ?? 'redact',
    };
    updateCsvMaskParams({ default_rule: patchLeafSubRule(base, patch, columnContext) });
  };

  const cardSurfaceClass = compact
    ? 'space-y-2 rounded-lg border border-slate-200 bg-white p-2.5'
    : 'space-y-2.5 rounded-lg border border-slate-200 bg-slate-50/70 p-3';

  return (
    <div data-testid={testId} className={compact ? 'space-y-3' : 'space-y-4'}>
      {/* Delimiter & Quoting Controls */}
      <div
        className={
          compact
            ? 'space-y-2.5 rounded-lg border border-slate-200 bg-white p-2.5'
            : 'space-y-3 rounded-lg border border-slate-200 bg-slate-50/70 p-3'
        }
      >
        <div className="grid grid-cols-[minmax(0,5fr)_minmax(0,7fr)] gap-2.5">
          <FormField
            id={`${csvRuleIdPrefix}-delimiter`}
            label="Delimiter"
            labelClassName="text-[11px]"
            error={csvDelimiterError}
            errorLive="polite"
            className="space-y-1"
          >
            {(controlProps) => (
              <div className="space-y-1.5">
                <Select
                  id={controlProps.id}
                  invalid={Boolean(csvDelimiterError) && !isCustomCsvDelimiter}
                  aria-invalid={
                    Boolean(csvDelimiterError) && !isCustomCsvDelimiter ? true : undefined
                  }
                  aria-describedby={controlProps['aria-describedby']}
                  data-testid="csv-delimiter-select"
                  disabled={!editable}
                  value={csvDelimiterSelectValue}
                  onChange={(e) => {
                    const selected = e.target.value;
                    if (selected === CSV_CUSTOM_SENTINEL) {
                      setCustomCsvDelimiterScope(csvScopeKey);
                      return;
                    }
                    setCustomCsvDelimiterScope(null);
                    setCsvDelimiterDraft(null);
                    if (
                      activeCsvQuoteDraft !== null &&
                      activeCsvQuoteDraft !== '' &&
                      validateCsvQuoteChar(activeCsvQuoteDraft, selected) === null
                    ) {
                      setCsvQuoteDraft(null);
                      updateCsvMaskParams({
                        delimiter: selected,
                        quote_char: activeCsvQuoteDraft,
                      });
                      return;
                    }
                    updateCsvMaskParams({ delimiter: selected });
                  }}
                  className="w-full rounded-md bg-white px-2 py-1.5 text-xs"
                >
                  {CSV_DELIMITER_PRESETS.map((preset) => (
                    <option key={preset.label} value={preset.value}>
                      {preset.label}
                    </option>
                  ))}
                  <option value={CSV_CUSTOM_SENTINEL}>Custom</option>
                </Select>
                {isCustomCsvDelimiter && (
                  <TextInput
                    id={`${csvRuleIdPrefix}-delimiter-custom`}
                    invalid={Boolean(csvDelimiterError)}
                    aria-label="Custom delimiter character"
                    aria-describedby={controlProps['aria-describedby']}
                    data-testid="csv-delimiter-input"
                    disabled={!editable}
                    value={effectiveCsvDelimiter}
                    placeholder="^"
                    onChange={(e) => {
                      const nextValue = e.target.value;
                      setCustomCsvDelimiterScope(csvScopeKey);
                      if (validateCsvDelimiter(nextValue) !== null) {
                        setCsvDelimiterDraft({ scope: csvDraftScopeKey, value: nextValue });
                        return;
                      }
                      if (
                        activeCsvQuoteDraft !== null &&
                        activeCsvQuoteDraft !== '' &&
                        validateCsvQuoteChar(activeCsvQuoteDraft, nextValue) === null
                      ) {
                        setCsvDelimiterDraft(null);
                        setCsvQuoteDraft(null);
                        updateCsvMaskParams({
                          delimiter: nextValue,
                          quote_char: activeCsvQuoteDraft,
                        });
                        return;
                      }
                      if (validateCsvQuoteChar(currentCsvQuoteChar, nextValue) !== null) {
                        setCsvDelimiterDraft({ scope: csvDraftScopeKey, value: nextValue });
                        return;
                      }
                      setCsvDelimiterDraft(null);
                      updateCsvMaskParams({ delimiter: nextValue });
                    }}
                    className="w-full rounded-md bg-white px-2.5 py-1.5 font-mono text-xs"
                  />
                )}
              </div>
            )}
          </FormField>

          <FormField
            id={`${csvRuleIdPrefix}-quote`}
            label="Quote"
            labelClassName="text-[11px]"
            error={csvQuoteError}
            errorLive="polite"
            className="space-y-1"
          >
            {(controlProps) => (
              <div className="space-y-1.5">
                <Select
                  id={controlProps.id}
                  invalid={Boolean(csvQuoteError) && !isCustomCsvQuote}
                  aria-invalid={Boolean(csvQuoteError) && !isCustomCsvQuote ? true : undefined}
                  aria-describedby={controlProps['aria-describedby']}
                  data-testid="csv-quote-select"
                  disabled={!editable}
                  value={csvQuoteSelectValue}
                  onChange={(e) => {
                    const selected = e.target.value;
                    if (selected === CSV_CUSTOM_SENTINEL) {
                      setCustomCsvQuoteScope(csvScopeKey);
                      return;
                    }
                    setCustomCsvQuoteScope(null);
                    setCsvQuoteDraft(null);
                    if (
                      activeCsvDelimiterDraft !== null &&
                      validateCsvDelimiter(activeCsvDelimiterDraft) === null &&
                      validateCsvQuoteChar(selected, activeCsvDelimiterDraft) === null
                    ) {
                      setCsvDelimiterDraft(null);
                      updateCsvMaskParams({
                        delimiter: activeCsvDelimiterDraft,
                        quote_char: selected,
                      });
                      return;
                    }
                    updateCsvMaskParams({ quote_char: selected });
                  }}
                  className="w-full rounded-md bg-white px-2 py-1.5 text-xs"
                >
                  {CSV_QUOTE_PRESETS.map((preset) => (
                    <option key={preset.label} value={preset.value}>
                      {preset.label}
                    </option>
                  ))}
                  <option value={CSV_CUSTOM_SENTINEL}>Custom</option>
                </Select>
                {isCustomCsvQuote && (
                  <TextInput
                    id={`${csvRuleIdPrefix}-quote-custom`}
                    invalid={Boolean(csvQuoteError)}
                    aria-label="Custom quote character"
                    aria-describedby={controlProps['aria-describedby']}
                    data-testid="csv-quote-input"
                    disabled={!editable}
                    value={effectiveCsvQuoteChar}
                    placeholder="`"
                    onChange={(e) => {
                      const nextValue = e.target.value;
                      setCustomCsvQuoteScope(csvScopeKey);
                      if (nextValue === '') {
                        setCsvQuoteDraft({ scope: csvDraftScopeKey, value: nextValue });
                        return;
                      }
                      if (
                        activeCsvDelimiterDraft !== null &&
                        validateCsvDelimiter(activeCsvDelimiterDraft) === null &&
                        validateCsvQuoteChar(nextValue, activeCsvDelimiterDraft) === null
                      ) {
                        setCsvDelimiterDraft(null);
                        setCsvQuoteDraft(null);
                        updateCsvMaskParams({
                          delimiter: activeCsvDelimiterDraft,
                          quote_char: nextValue,
                        });
                        return;
                      }
                      if (validateCsvQuoteChar(nextValue, effectiveCsvDelimiter) !== null) {
                        setCsvQuoteDraft({ scope: csvDraftScopeKey, value: nextValue });
                        return;
                      }
                      setCsvQuoteDraft(null);
                      updateCsvMaskParams({ quote_char: nextValue });
                    }}
                    className="w-full rounded-md bg-white px-2.5 py-1.5 font-mono text-xs"
                  />
                )}
              </div>
            )}
          </FormField>
        </div>

        <div className="space-y-1">
          <label
            className={`flex items-center gap-2 text-xs ${
              !editable || isCsvQuotingDisabled
                ? 'cursor-not-allowed text-slate-500'
                : 'text-slate-700'
            }`}
          >
            <Checkbox
              data-testid="csv-preserve-quotes-checkbox"
              disabled={!editable || isCsvQuotingDisabled}
              checked={currentCsvPreserveQuotes}
              aria-describedby={
                isCsvQuotingDisabled ? `${csvRuleIdPrefix}-quote-disabled-note` : undefined
              }
              onChange={(e) => updateCsvMaskParams({ preserve_quotes: e.target.checked })}
            />
            <span>Preserve quotes on originally quoted fields</span>
          </label>
          {isCsvQuotingDisabled && (
            <p
              id={`${csvRuleIdPrefix}-quote-disabled-note`}
              data-testid="csv-quote-disabled-note"
              className="pl-6 text-[11px] text-slate-500"
            >
              Quoting is disabled; fields are parsed and emitted without quote wrappers.
            </p>
          )}
        </div>
      </div>

      {/* Field Index Rules Header */}
      <div className={compact ? 'space-y-1.5' : 'space-y-2'}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-600">
              Field index rules
            </span>
            <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700">
              {currentCsvIndexRules.length} {currentCsvIndexRules.length === 1 ? 'rule' : 'rules'}
            </span>
          </div>
          {editable && (
            <OutlinedButton
              ref={addCsvRuleButtonRef}
              type="button"
              data-testid="add-csv-index-rule-button"
              onClick={handleAddCsvIndexRule}
              size="sm"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Add rule
            </OutlinedButton>
          )}
        </div>
        {!compact && (
          <p className="text-[11px] text-slate-500">
            Mask RFC 4180 delimited fields by zero-based index (0..1023). Nested composite rules are
            not allowed.
          </p>
        )}
        {isLowerEnvSensitive && (
          <p data-testid="csv-mask-lower-env-guardrail" className="text-[11px] text-slate-500">
            In <span className="font-mono">lower-env</span>,{' '}
            <span className="font-mono">{classification}</span> columns block{' '}
            {isLowerEnvSecret
              ? 'keep, cast, redact, generalize, and noise leaf actions.'
              : 'keep, cast, generalize, and noise leaf actions (redact keep_last is capped at 4).'}
          </p>
        )}
        {csvValidation?.rulesError && (
          <p role="alert" className="text-xs text-rose-700">
            {csvValidation.rulesError}
          </p>
        )}
      </div>

      {/* Ordered Field Index Rule Cards */}
      <div className={compact ? 'space-y-2' : 'space-y-2.5'}>
        {currentCsvIndexRules.map((sub, idx) => {
          const indexSyntaxHint = csvValidation?.indexErrors[idx] ?? null;
          const csvDeleteRef = getCsvRuleDeleteBtnRef(idx);
          const csvFallbackRef = csvRuleReorderFocus.getItemFallbackRef(idx);
          const setCsvDeleteBtnRef = (node: HTMLButtonElement | null) => {
            csvDeleteRef(node);
            csvFallbackRef(node);
          };
          const isLeafActionBlocked = isLowerEnvLeafActionBlocked(sub.action, columnContext);
          const leafActionBlockedId = `${csvRuleIdPrefix}-${idx}-blocked-action`;

          return (
            <div
              key={`csv-index-rule-${idx}`}
              data-testid={`csv-index-rule-${idx}`}
              className={cardSurfaceClass}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-700">
                  #{idx + 1}
                </span>
                {editable && (
                  <div className="flex items-center gap-1">
                    <ReorderButtons
                      index={idx}
                      totalCount={currentCsvIndexRules.length}
                      moveUpLabel={`Move CSV index rule ${idx + 1} up`}
                      moveDownLabel={`Move CSV index rule ${idx + 1} down`}
                      itemLabel={`CSV field ${sub.index}`}
                      onMove={(delta) => handleMoveCsvIndexRule(idx, delta)}
                      reorderFocus={csvRuleReorderFocus}
                      variant="ghost"
                    />
                    <button
                      ref={setCsvDeleteBtnRef}
                      type="button"
                      aria-label={`Delete CSV index rule ${idx + 1}`}
                      disabled={currentCsvIndexRules.length <= 1 && !currentCsvDefaultRule}
                      onClick={() => handleDeleteCsvIndexRule(idx)}
                      className="rounded p-1 text-slate-500 hover:bg-rose-50 hover:text-rose-700 disabled:opacity-35"
                    >
                      <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                )}
              </div>

              <CompositeLeafSubRuleControls
                action={sub.action}
                keyName={sub.key_name}
                transformParams={sub.transform_params}
                classification={classification}
                allowedLowerEnvLeafActionSet={allowedLowerEnvLeafActionSet}
                isLeafActionBlocked={isLeafActionBlocked}
                blockedActionWarningId={leafActionBlockedId}
                blockedActionWarningTestId={`csv-index-rule-${idx}-blocked-action-warning`}
                tokenizationKeys={tokenizationKeys}
                canReadKeys={canReadKeys}
                keysQueryStatus={keysQueryStatus}
                editable={editable}
                maxKeepLast={maxKeepLast}
                isLowerEnvPhiDirect={isLowerEnvPhiDirect}
                environment={environment}
                draftSourceKey={`${draftSourceKey}:csv-${idx}`}
                leadingGridControl={
                  <FormField
                    id={`${csvRuleIdPrefix}-${idx}-index`}
                    label="Field index (0-based)"
                    labelClassName="text-[11px]"
                    error={indexSyntaxHint}
                    errorLive="polite"
                    className="space-y-1"
                  >
                    {(controlProps) => (
                      <TextInput
                        {...controlProps}
                        type="number"
                        min={0}
                        max={MAX_CSV_FIELD_INDEX - 1}
                        step={1}
                        disabled={!editable}
                        value={String(sub.index)}
                        onChange={(e) => {
                          const parsed = Number.parseInt(e.target.value, 10);
                          handleUpdateCsvIndexRule(idx, {
                            index: Number.isNaN(parsed) ? 0 : parsed,
                          });
                        }}
                        className="w-full rounded-md bg-white px-2.5 py-1.5 font-mono text-xs"
                      />
                    )}
                  </FormField>
                }
                onChange={(patch) => handleUpdateCsvIndexRule(idx, patch)}
              />
            </div>
          );
        })}
      </div>

      {/* Default Rule for Unmapped Fields */}
      <div className="space-y-2.5 border-t border-slate-200 pt-3">
        {(() => {
          const isDefaultRuleUnsupported =
            currentCsvDefaultRule !== null &&
            !isCompositeLeafActionSupported(currentCsvDefaultRule.action);
          const isDefaultRuleBlocked =
            (isLowerEnvSensitive && !currentCsvDefaultRule) ||
            (currentCsvDefaultRule !== null &&
              isLowerEnvLeafActionBlocked(currentCsvDefaultRule.action, columnContext));
          const hasDefaultRuleError = isDefaultRuleUnsupported || isDefaultRuleBlocked;
          const defaultRuleBlockedId = `${csvRuleIdPrefix}-default-blocked-action`;
          return (
            <>
              <label className="block text-xs font-medium text-slate-700">
                Default rule for unmapped fields
                <Select
                  data-testid="csv-default-rule-select"
                  disabled={!editable}
                  aria-invalid={hasDefaultRuleError || undefined}
                  aria-describedby={hasDefaultRuleError ? defaultRuleBlockedId : undefined}
                  value={currentCsvDefaultRule ? currentCsvDefaultRule.action : '__none__'}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val === '__none__') {
                      handleUpdateCsvDefaultRule(null);
                    } else {
                      handleUpdateCsvDefaultRule({ action: val as ColumnAction });
                    }
                  }}
                  className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
                >
                  <option value="__none__" disabled={isLowerEnvSensitive}>
                    Keep (unmasked)
                    {isLowerEnvSensitive ? ' (blocked in lower-env)' : ''}
                  </option>
                  {isDefaultRuleUnsupported && currentCsvDefaultRule && (
                    <option value={currentCsvDefaultRule.action} disabled>
                      {currentCsvDefaultRule.action} (not supported in composite rules)
                    </option>
                  )}
                  {COMPOSITE_LEAF_ACTIONS.map((leaf) => {
                    const disabledOption = !allowedLowerEnvLeafActionSet.has(leaf);
                    return (
                      <option key={leaf} value={leaf} disabled={disabledOption}>
                        {leaf}
                        {disabledOption ? ' (blocked in lower-env)' : ''}
                      </option>
                    );
                  })}
                </Select>
              </label>

              {isDefaultRuleUnsupported && currentCsvDefaultRule ? (
                <p
                  id={defaultRuleBlockedId}
                  role="alert"
                  data-testid="csv-default-rule-blocked-warning"
                  className="flex items-start gap-1.5 rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-900"
                >
                  <TriangleExclamationPoint
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600"
                    aria-hidden="true"
                  />
                  <span>
                    Default rule action{' '}
                    <span className="font-mono">{currentCsvDefaultRule.action}</span> is not
                    supported inside composite transforms. Choose a supported composite leaf action
                    before saving.
                  </span>
                </p>
              ) : isDefaultRuleBlocked ? (
                <p
                  id={defaultRuleBlockedId}
                  role="alert"
                  data-testid="csv-default-rule-blocked-warning"
                  className="flex items-start gap-1.5 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900"
                >
                  <TriangleExclamationPoint
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600"
                    aria-hidden="true"
                  />
                  <span>
                    {currentCsvDefaultRule ? (
                      <>
                        Default rule action{' '}
                        <span className="font-mono">{currentCsvDefaultRule.action}</span> is blocked
                        in <span className="font-mono">lower-env</span> for{' '}
                        <span className="font-mono">{classification}</span> columns. Choose an
                        allowed action before saving.
                      </>
                    ) : (
                      <>
                        Leaving unmapped CSV fields unmasked (
                        <span className="font-mono">keep</span>) is blocked in{' '}
                        <span className="font-mono">lower-env</span> for{' '}
                        <span className="font-mono">{classification}</span> columns. Choose an
                        explicit default rule (such as <span className="font-mono">null</span> or{' '}
                        <span className="font-mono">drop</span>) before saving.
                      </>
                    )}
                  </span>
                </p>
              ) : null}
            </>
          );
        })()}

        {currentCsvDefaultRule && (
          <div
            className={
              compact
                ? 'space-y-2 rounded-lg border border-slate-200 bg-white p-2.5'
                : 'space-y-2 rounded-lg border border-slate-200 bg-slate-50/70 p-2.5'
            }
          >
            {actionSupportsKeyName(
              currentCsvDefaultRule.action,
              currentCsvDefaultRule.transform_params ?? null,
            ) && (
              <KeyReferenceField
                label="Default rule key reference"
                emptyOptionLabel={
                  actionRequiresKeyName(currentCsvDefaultRule.action)
                    ? 'Select key…'
                    : 'Default preview key'
                }
                placeholder="patient-key"
                value={currentCsvDefaultRule.key_name}
                tokenizationKeys={tokenizationKeys}
                canReadKeys={canReadKeys}
                keysQueryStatus={keysQueryStatus}
                editable={editable}
                compact
                required={actionRequiresKeyName(currentCsvDefaultRule.action)}
                error={
                  editable
                    ? validateCompositeLeafRule(currentCsvDefaultRule, {
                        requireFindAndReplaceParams: false,
                        columnContext: {
                          environment,
                          classification,
                        },
                      }).keyError
                    : null
                }
                showUnregisteredBadge
                onChange={(nextKey) =>
                  handleUpdateCsvDefaultRule({
                    key_name: nextKey?.trim() || undefined,
                  })
                }
              />
            )}
            <LeafTransformParamsEditor
              action={currentCsvDefaultRule.action}
              params={currentCsvDefaultRule.transform_params ?? null}
              editable={editable}
              maxKeepLast={maxKeepLast}
              isLowerEnvPhiDirect={isLowerEnvPhiDirect}
              environment={environment}
              draftSourceKey={`${draftSourceKey}:csv-default`}
              compact
              onChange={(nextSubParams) =>
                handleUpdateCsvDefaultRule({
                  transform_params: nextSubParams ?? undefined,
                })
              }
            />
          </div>
        )}
      </div>

      {/* Parse Error Fallback Selector */}
      <ParseErrorFallbackField
        value={currentParseErrorFallback}
        editable={editable}
        isLowerEnvSensitive={isLowerEnvSensitive}
        isLowerEnvSecret={isLowerEnvSecret}
        testId="csv-parse-error-fallback-select"
        onChange={(nextFallback) => updateCsvMaskParams({ on_parse_error: nextFallback })}
      />
    </div>
  );
}

// =============================================================================
// RegexMaskRulesEditor (regex_mask)
// =============================================================================

export interface RegexMaskRulesEditorProps {
  params: TransformParams | null | undefined;
  editable: boolean;
  environment: PolicyEnvironment;
  classification: ClassificationLabel | null | undefined;
  maxKeepLast: number;
  isLowerEnvPhiDirect: boolean;
  tokenizationKeys: readonly SecretRef[];
  canReadKeys: boolean;
  keysQueryStatus?: PickerQueryStatus;
  draftSourceKey: string;
  onChange: (nextParams: TransformParams) => void;
  compact?: boolean;
  testId?: string;
  fallbackFocusRefs?: ReadonlyArray<RefObject<HTMLElement | null>>;
}

export function RegexMaskRulesEditor({
  params,
  editable,
  environment,
  classification,
  maxKeepLast,
  isLowerEnvPhiDirect,
  tokenizationKeys,
  canReadKeys,
  keysQueryStatus,
  draftSourceKey,
  onChange,
  compact = false,
  testId = 'regex-mask-rules',
  fallbackFocusRefs,
}: RegexMaskRulesEditorProps) {
  const regexRuleIdPrefix = useId();
  const addRegexRuleButtonRef = useRef<HTMLButtonElement | null>(null);

  const regexColumnContext: PolicyColumnContext = useMemo(
    () => ({ environment, classification: classification ?? null }),
    [environment, classification],
  );
  const isLowerEnvSensitive = isLowerEnvSensitiveColumn(environment, classification);
  const isLowerEnvSecret = environment === 'lower-env' && classification === 'secret';

  const allowedRegexGroupActionSet = useMemo(
    () => new Set(allowedRegexGroupActions(regexColumnContext)),
    [regexColumnContext],
  );

  const regexRulesParam = params?.regex_rules;
  const currentRegexRules: RegexRuleParam[] = useMemo(
    () =>
      regexRulesParam && regexRulesParam.length > 0
        ? regexRulesParam
        : defaultRegexRules(regexColumnContext),
    [regexRulesParam, regexColumnContext],
  );
  const currentReplaceAll = params?.replace_all !== false;
  const currentNoMatchFallback: NoMatchFallback = params?.on_no_match ?? 'null';

  const { armRemovalFocus: armRegexRuleRemovalFocus, getItemRef: getRegexRuleDeleteBtnRef } =
    useListRemovalFocus({
      itemCount: currentRegexRules.length,
      fallbackRef: addRegexRuleButtonRef,
      fallbackRefs: fallbackFocusRefs,
      fallbackToMainContent: false,
    });
  const regexRuleReorderFocus = useListReorderFocus({
    fallbackRef: addRegexRuleButtonRef,
    fallbackRefs: fallbackFocusRefs,
    fallbackToMainContent: false,
  });

  const updateRegexMaskParams = (
    nextRules: RegexRuleParam[],
    nextReplaceAll: boolean = currentReplaceAll,
    nextFallback: NoMatchFallback = currentNoMatchFallback,
  ) => {
    onChange({
      regex_rules: nextRules,
      replace_all: nextReplaceAll,
      on_no_match: nextFallback,
    });
  };

  const handleAddRegexRule = () => {
    updateRegexMaskParams([
      ...currentRegexRules,
      {
        pattern: '([0-9]+)',
        groups: [defaultRegexCaptureGroup(regexColumnContext)],
      },
    ]);
  };

  const handleUpdateRegexPattern = (index: number, nextPattern: string) => {
    const inspection = inspectRegexPattern(nextPattern);
    const next = currentRegexRules.map((rule, i) => {
      if (i !== index) return rule;
      let nextGroups = rule.groups;
      if (inspection.valid && inspection.captureGroupCount !== rule.groups.length) {
        nextGroups = Array.from({ length: inspection.captureGroupCount }, (_, gIdx) => {
          const existing = rule.groups[gIdx];
          if (existing) return existing;
          return defaultRegexCaptureGroup(regexColumnContext);
        });
      }
      return {
        ...rule,
        pattern: nextPattern,
        groups: nextGroups,
      };
    });
    updateRegexMaskParams(next);
  };

  const handleUpdateRegexGroup = (
    ruleIndex: number,
    groupIndex: number,
    patch: Partial<RegexCaptureGroupParam>,
  ) => {
    const next = currentRegexRules.map((rule, rIdx) => {
      if (rIdx !== ruleIndex) return rule;
      const nextGroups = rule.groups.map((grp, gIdx) =>
        gIdx === groupIndex ? patchLeafSubRule(grp, patch, regexColumnContext) : grp,
      );
      return { ...rule, groups: nextGroups };
    });
    updateRegexMaskParams(next);
  };

  const handleMoveRegexRule = (index: number, delta: -1 | 1) => {
    const next = reorderListItem(currentRegexRules, index, delta);
    if (!next) return;
    updateRegexMaskParams(next);
  };

  const handleDeleteRegexRule = (index: number) => {
    if (currentRegexRules.length <= 1) return;
    armRegexRuleRemovalFocus(index);
    const next = currentRegexRules.filter((_, i) => i !== index);
    updateRegexMaskParams(next);
  };

  const cardSurfaceClass = compact
    ? 'rounded-lg border border-slate-200 bg-white p-2.5 space-y-2.5'
    : 'rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-3';

  return (
    <div data-testid={testId} className={compact ? 'space-y-3' : 'space-y-4'}>
      {/* Regex Rules Header */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-600">
              Regex rules
            </span>
            <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700">
              {currentRegexRules.length} {currentRegexRules.length === 1 ? 'rule' : 'rules'}
            </span>
          </div>
          {editable && (
            <OutlinedButton
              ref={addRegexRuleButtonRef}
              type="button"
              data-testid="add-regex-rule-button"
              onClick={handleAddRegexRule}
              size="sm"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Add rule
            </OutlinedButton>
          )}
        </div>
        {!compact && (
          <p className="text-[11px] text-slate-500">
            Evaluated in order using linear-time regex. Capture groups{' '}
            <code className="font-mono">(...)</code> map positionally to leaf sub-generators.
          </p>
        )}
      </div>

      {/* Ordered Regex Rule Cards */}
      <div className={compact ? 'space-y-2' : 'space-y-3'}>
        {currentRegexRules.map((rule, idx) => {
          const inspection = inspectRegexPattern(rule.pattern);
          const arityError =
            inspection.valid && inspection.captureGroupCount !== rule.groups.length
              ? `Pattern has ${inspection.captureGroupCount} capture group(s) but ${rule.groups.length} group rule(s) are configured.`
              : null;
          const patternError = !inspection.valid ? inspection.error : arityError;

          const trimmedPattern = rule.pattern.trim();
          const regexRuleLabel = trimmedPattern
            ? `regex rule ${trimmedPattern}`
            : `regex rule ${idx + 1}`;
          const regexDeleteRef = getRegexRuleDeleteBtnRef(idx);
          const regexFallbackRef = regexRuleReorderFocus.getItemFallbackRef(idx);
          const setRegexDeleteBtnRef = (node: HTMLButtonElement | null) => {
            regexDeleteRef(node);
            regexFallbackRef(node);
          };

          return (
            <div
              key={`regex-rule-${idx}`}
              data-testid={`regex-rule-${idx}`}
              className={cardSurfaceClass}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-700">
                  #{idx + 1}
                </span>
                {editable && (
                  <div className="flex items-center gap-1">
                    <ReorderButtons
                      index={idx}
                      totalCount={currentRegexRules.length}
                      moveUpLabel={`Move regex rule ${idx + 1} up`}
                      moveDownLabel={`Move regex rule ${idx + 1} down`}
                      itemLabel={regexRuleLabel}
                      onMove={(delta) => handleMoveRegexRule(idx, delta)}
                      reorderFocus={regexRuleReorderFocus}
                      variant="ghost"
                    />
                    <button
                      ref={setRegexDeleteBtnRef}
                      type="button"
                      aria-label={`Delete regex rule ${idx + 1}`}
                      disabled={currentRegexRules.length <= 1}
                      onClick={() => handleDeleteRegexRule(idx)}
                      className="rounded p-1 text-slate-500 hover:bg-rose-50 hover:text-rose-700 disabled:opacity-35"
                    >
                      <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                )}
              </div>

              {/* Pattern Input */}
              <div className="space-y-1">
                <FormField
                  id={`${regexRuleIdPrefix}-${idx}`}
                  label="Pattern"
                  labelClassName="text-[11px]"
                  error={patternError}
                  errorLive="polite"
                  className="space-y-1"
                >
                  {(controlProps) => (
                    <TextInput
                      {...controlProps}
                      data-testid={`regex-pattern-input-${idx}`}
                      disabled={!editable}
                      value={rule.pattern}
                      placeholder="^ProductId:([0-9]{3})-BuyerId:([0-9]{3})$"
                      onChange={(e) => handleUpdateRegexPattern(idx, e.target.value)}
                      className="w-full rounded-md bg-white px-2.5 py-1.5 font-mono text-xs"
                    />
                  )}
                </FormField>
                {inspection.valid && !arityError && (
                  <p
                    data-testid={`regex-pattern-capture-summary-${idx}`}
                    className="flex items-center gap-1.5 text-[11px] text-slate-600"
                  >
                    <CircleCheck
                      className="h-3.5 w-3.5 shrink-0 text-emerald-700"
                      aria-hidden="true"
                    />
                    <span>
                      {inspection.captureGroupCount} top-level capture{' '}
                      {inspection.captureGroupCount === 1 ? 'group' : 'groups'} detected
                      (non-capturing and nested groups preserved).
                    </span>
                  </p>
                )}
              </div>

              {/* Capture Groups */}
              {rule.groups.length > 0 && (
                <div className="space-y-2">
                  <span className="block text-[11px] font-medium text-slate-700">
                    Capture groups
                  </span>
                  <div className="space-y-2">
                    {rule.groups.map((grp, gIdx) => {
                      const isGroupActionBlocked = isLowerEnvLeafActionBlocked(
                        grp.action,
                        regexColumnContext,
                      );
                      const groupBlockedWarningId = `${regexRuleIdPrefix}-${idx}-group-${gIdx}-blocked-action`;
                      return (
                        <div
                          key={`regex-rule-${idx}-group-${gIdx}`}
                          data-testid={`regex-rule-${idx}-group-${gIdx}`}
                          className={
                            compact
                              ? 'rounded-md border border-slate-200 bg-slate-50/70 p-2 space-y-2'
                              : 'rounded-md border border-slate-200 bg-white p-2.5 space-y-2'
                          }
                        >
                          <CompositeLeafSubRuleControls
                            action={grp.action}
                            keyName={grp.key_name}
                            transformParams={grp.transform_params}
                            classification={classification}
                            allowedLowerEnvLeafActionSet={allowedRegexGroupActionSet}
                            isLeafActionBlocked={isGroupActionBlocked}
                            blockedActionWarningId={groupBlockedWarningId}
                            blockedActionWarningTestId={`regex-rule-${idx}-group-${gIdx}-blocked-action-warning`}
                            tokenizationKeys={tokenizationKeys}
                            canReadKeys={canReadKeys}
                            keysQueryStatus={keysQueryStatus}
                            editable={editable}
                            maxKeepLast={maxKeepLast}
                            isLowerEnvPhiDirect={isLowerEnvPhiDirect}
                            environment={environment}
                            draftSourceKey={`${draftSourceKey}:regex-${idx}-group-${gIdx}`}
                            inlineLeadingBadge={
                              <span className="inline-flex shrink-0 items-center rounded border border-sky-200/80 bg-sky-50 px-1.5 py-0.5 text-[11px] font-semibold text-sky-800">
                                Group {gIdx + 1}
                              </span>
                            }
                            actionAriaLabel={`Rule ${idx + 1} Group ${gIdx + 1} action`}
                            onChange={(patch) => handleUpdateRegexGroup(idx, gIdx, patch)}
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Replace all matches */}
      <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-700">
        <Checkbox
          data-testid="regex-replace-all-checkbox"
          disabled={!editable}
          checked={currentReplaceAll}
          onChange={(e) =>
            updateRegexMaskParams(currentRegexRules, e.target.checked, currentNoMatchFallback)
          }
        />
        <span className="font-medium">Replace all matches</span>
      </label>

      {/* No-match fallback */}
      <div className="space-y-1.5 border-t border-slate-200 pt-3">
        <label className="block text-xs font-medium text-slate-700">
          No-match fallback
          <Select
            data-testid="no-match-fallback-select"
            disabled={!editable}
            value={currentNoMatchFallback}
            onChange={(e) =>
              updateRegexMaskParams(
                currentRegexRules,
                currentReplaceAll,
                e.target.value as NoMatchFallback,
              )
            }
            className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
          >
            {NO_MATCH_FALLBACKS.map((fb) => {
              const disabledOption =
                (isLowerEnvSensitive && fb === 'keep') || (isLowerEnvSecret && fb === 'redact');
              return (
                <option key={fb} value={fb} disabled={disabledOption}>
                  {formatNoMatchFallback(fb)}
                  {disabledOption ? ' (blocked in lower-env)' : ''}
                </option>
              );
            })}
          </Select>
        </label>
        {isLowerEnvSensitive && (
          <p className="flex items-center gap-1.5 text-[11px] text-slate-500">
            <Info className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
            <span>Raw passthrough is blocked in lower-env.</span>
          </p>
        )}
      </div>
    </div>
  );
}
