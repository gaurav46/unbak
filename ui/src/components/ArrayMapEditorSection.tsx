import { useId } from 'react';
import { ArrowRight, ListTree, Plus, Trash, TriangleExclamationPoint } from 'lucide-react';
import type {
  ArrayElementRuleParam,
  ClassificationLabel,
  ColumnAction,
  ParseErrorFallback,
  PathRuleParam,
  PolicyEnvironment,
  PreviewSamplePair,
  SecretRef,
  TransformParams,
} from '../api/types';
import {
  getLowerEnvForbiddenActionReason,
  isLowerEnvActionForbidden,
  isLowerEnvActionForbiddenWithParams,
  isLowerEnvOnElementErrorForbidden,
} from '../lib/lowerEnvGuardrails';
import {
  ARRAY_MAP_ELEMENT_ACTIONS,
  actionSupportsKeyName,
  allowedLowerEnvLeafActions,
  defaultArrayMapParams,
  defaultPathRuleForAction,
  formatColumnActionLabel,
  seedTransformParamsForAction,
} from '../lib/transformParams';
import { Checkbox, OutlinedButton, Select, TextInput } from './FormControls';
import { LeafTransformParamsEditor } from './LeafTransformParamsEditor';

const ON_ELEMENT_ERROR_OPTIONS: ReadonlyArray<{
  value: ParseErrorFallback;
  label: string;
}> = [
  { value: 'null', label: 'Null element' },
  { value: 'fail_run', label: 'Fail job' },
  { value: 'keep', label: 'Keep original' },
  { value: 'redact', label: 'Redact element' },
];

export interface ArrayMapEditorSectionProps {
  params: TransformParams | null | undefined;
  editable: boolean;
  environment: PolicyEnvironment;
  classification: ClassificationLabel | null | undefined;
  maxKeepLast: number;
  isLowerEnvPhiDirect: boolean;
  draftSourceKey: string;
  availableKeys?: readonly SecretRef[];
  onChange: (next: TransformParams) => void;
}

export function ArrayMapEditorSection({
  params,
  editable,
  environment,
  classification,
  maxKeepLast,
  isLowerEnvPhiDirect,
  draftSourceKey,
  availableKeys = [],
  onChange,
}: ArrayMapEditorSectionProps) {
  const preserveNullsId = useId();
  const onElementErrorId = useId();
  const elementActionId = useId();
  const elementKeyNameId = useId();

  const defaults = defaultArrayMapParams();
  const elementRule: ArrayElementRuleParam = params?.element_rule ?? defaults.element_rule!;
  const preserveNullElements = params?.preserve_null_elements !== false;
  const onElementError: ParseErrorFallback = params?.on_element_error ?? 'null';

  const elemAction = elementRule.action;
  const elemParams = elementRule.transform_params ?? null;
  const elemKeyName = elementRule.key_name ?? '';

  const isElemSemiStructured =
    elemAction === 'json_mask' || elemAction === 'xml_mask' || elemAction === 'html_mask';
  const isElemRegex = elemAction === 'regex_mask';
  const isElemCsv = elemAction === 'csv_mask';
  const isElemLeaf = !isElemSemiStructured && !isElemRegex && !isElemCsv;
  const elemSupportsKey = actionSupportsKeyName(elemAction, elemParams);

  const onErrorForbidden = isLowerEnvOnElementErrorForbidden(
    environment,
    classification,
    onElementError,
  );
  const elemActionForbidden = isLowerEnvActionForbiddenWithParams(
    environment,
    classification,
    elemAction,
    elemParams,
  );

  const columnContext = { environment, classification: classification ?? null };
  const allowedLeafSubActions = allowedLowerEnvLeafActions(columnContext);

  const emit = (patch: Partial<TransformParams>) => {
    onChange({
      element_rule: patch.element_rule ?? elementRule,
      preserve_null_elements:
        patch.preserve_null_elements !== undefined
          ? patch.preserve_null_elements
          : preserveNullElements,
      on_element_error: patch.on_element_error ?? onElementError,
    });
  };

  const handleElementActionChange = (nextAction: ColumnAction) => {
    const seededParams = seedTransformParamsForAction(nextAction, null, columnContext);
    const nextElem: ArrayElementRuleParam = {
      action: nextAction,
      ...(seededParams ? { transform_params: seededParams } : {}),
    };
    if (actionSupportsKeyName(nextAction, seededParams) && elemKeyName.trim()) {
      nextElem.key_name = elemKeyName.trim();
    }
    emit({ element_rule: nextElem });
  };

  const handleElementParamsChange = (nextElemParams: TransformParams | null) => {
    const nextElem: ArrayElementRuleParam = {
      action: elemAction,
      ...(nextElemParams ? { transform_params: nextElemParams } : {}),
    };
    if (actionSupportsKeyName(elemAction, nextElemParams) && elemKeyName.trim()) {
      nextElem.key_name = elemKeyName.trim();
    }
    emit({ element_rule: nextElem });
  };

  const handleElementKeyChange = (nextKey: string) => {
    const trimmed = nextKey.trim();
    const nextElem: ArrayElementRuleParam = {
      action: elemAction,
      ...(trimmed ? { key_name: trimmed } : {}),
      ...(elemParams ? { transform_params: elemParams } : {}),
    };
    emit({ element_rule: nextElem });
  };

  const currentPathRules: PathRuleParam[] = elemParams?.path_rules ?? [];

  return (
    <div className="space-y-3" data-testid="array-map-editor-section">
      {/* Compact row: Preserve null elements + On element error */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label
          htmlFor={preserveNullsId}
          className="inline-flex items-center gap-2 text-xs font-medium text-slate-800"
        >
          <Checkbox
            id={preserveNullsId}
            data-testid="array-map-preserve-null-elements"
            checked={preserveNullElements}
            disabled={!editable}
            onChange={(e) => emit({ preserve_null_elements: e.target.checked })}
          />
          <span>Preserve null elements</span>
        </label>

        <div className="flex items-center gap-1.5">
          <label
            htmlFor={onElementErrorId}
            className="text-xs font-medium text-slate-600 whitespace-nowrap"
          >
            On element error
          </label>
          <Select
            id={onElementErrorId}
            data-testid="array-map-on-element-error"
            value={onElementError}
            disabled={!editable}
            onChange={(e) => emit({ on_element_error: e.target.value as ParseErrorFallback })}
            className="rounded-md px-2 py-1 text-xs"
          >
            {ON_ELEMENT_ERROR_OPTIONS.map((opt) => {
              const blocked = isLowerEnvOnElementErrorForbidden(
                environment,
                classification,
                opt.value,
              );
              return (
                <option key={opt.value} value={opt.value} disabled={blocked}>
                  {blocked ? `${opt.label} (blocked in lower-env)` : opt.label}
                </option>
              );
            })}
          </Select>
        </div>
      </div>

      {onErrorForbidden && (
        <div
          role="alert"
          data-testid="array-map-on-error-guardrail-warning"
          className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-2 text-xs text-amber-900"
        >
          <TriangleExclamationPoint
            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
            aria-hidden="true"
          />
          <span>
            Lower-env guardrail blocks <code className="font-mono">{onElementError}</code> on
            element error for <code className="font-mono">{classification}</code>. Choose Null
            element or Fail job.
          </span>
        </div>
      )}

      {/* Indented sub-card: Element transform */}
      <div
        data-testid="array-map-element-transform-card"
        className="rounded-lg border border-slate-200 bg-slate-50/80 p-3 space-y-3"
      >
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-xs font-semibold text-slate-900">Element transform</h4>
          <ListTree className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
        </div>

        <div className="space-y-1">
          <label htmlFor={elementActionId} className="block text-[11px] font-medium text-slate-600">
            Generator
          </label>
          <Select
            id={elementActionId}
            data-testid="array-map-element-action-select"
            value={elemAction}
            disabled={!editable}
            onChange={(e) => handleElementActionChange(e.target.value as ColumnAction)}
            className="w-full rounded-md bg-white px-2.5 py-1.5 text-xs"
          >
            {ARRAY_MAP_ELEMENT_ACTIONS.map((act) => {
              const blocked = isLowerEnvActionForbidden(environment, classification, act);
              return (
                <option key={act} value={act} disabled={blocked}>
                  {blocked
                    ? `${formatColumnActionLabel(act)} (blocked in lower-env)`
                    : formatColumnActionLabel(act)}
                </option>
              );
            })}
          </Select>
          <p className="text-[11px] text-slate-500">
            Supports Character Scramble, JSON Mask, Regex Mask, Tokenize, Fake, Redact
          </p>
        </div>

        {elemActionForbidden && (
          <div
            role="alert"
            data-testid="array-map-element-guardrail-warning"
            className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-2 text-xs text-amber-900"
          >
            <TriangleExclamationPoint
              className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
              aria-hidden="true"
            />
            <span>{getLowerEnvForbiddenActionReason(elemAction, classification)}</span>
          </div>
        )}

        {/* Leaf inner generator params */}
        {isElemLeaf && (
          <LeafTransformParamsEditor
            action={elemAction}
            params={elemParams}
            editable={editable}
            maxKeepLast={maxKeepLast}
            isLowerEnvPhiDirect={isLowerEnvPhiDirect}
            environment={environment}
            draftSourceKey={`${draftSourceKey}:array_map:${elemAction}`}
            onChange={handleElementParamsChange}
          />
        )}

        {/* Semi-structured inner generator (json_mask / xml_mask / html_mask) */}
        {isElemSemiStructured && (
          <div className="space-y-2" data-testid="array-map-nested-path-rules">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-slate-700">Path rules</span>
              {editable && (
                <OutlinedButton
                  type="button"
                  size="sm"
                  onClick={() => {
                    const nextRule = defaultPathRuleForAction(
                      elemAction,
                      elemAction === 'json_mask' ? '$.email' : '/record/email',
                      columnContext,
                    );
                    handleElementParamsChange({
                      ...elemParams,
                      path_rules: [...currentPathRules, nextRule],
                      on_parse_error: elemParams?.on_parse_error ?? 'null',
                    });
                  }}
                >
                  <Plus className="h-3 w-3" aria-hidden="true" />
                  Add path
                </OutlinedButton>
              )}
            </div>
            {currentPathRules.map((rule, idx) => (
              <div
                key={`elem-path-${idx}`}
                className="flex items-center gap-1.5 rounded-md border border-slate-200 bg-white p-2"
              >
                <TextInput
                  aria-label={`Element path ${idx + 1}`}
                  disabled={!editable}
                  value={rule.path}
                  placeholder="$.email"
                  onChange={(e) => {
                    const next = currentPathRules.map((r, i) =>
                      i === idx ? { ...r, path: e.target.value } : r,
                    );
                    handleElementParamsChange({
                      ...elemParams,
                      path_rules: next,
                      on_parse_error: elemParams?.on_parse_error ?? 'null',
                    });
                  }}
                  className="min-w-0 flex-1 rounded px-2 py-1 font-mono text-xs"
                />
                <Select
                  aria-label={`Element path ${idx + 1} action`}
                  disabled={!editable}
                  value={rule.action}
                  onChange={(e) => {
                    const nextAct = e.target.value as ColumnAction;
                    const next = currentPathRules.map((r, i) =>
                      i === idx ? { ...r, action: nextAct } : r,
                    );
                    handleElementParamsChange({
                      ...elemParams,
                      path_rules: next,
                      on_parse_error: elemParams?.on_parse_error ?? 'null',
                    });
                  }}
                  className="rounded px-2 py-1 text-xs"
                >
                  {allowedLeafSubActions.map((act) => (
                    <option key={act} value={act}>
                      {formatColumnActionLabel(act)}
                    </option>
                  ))}
                </Select>
                {editable && currentPathRules.length > 1 && (
                  <button
                    type="button"
                    aria-label={`Remove element path ${idx + 1}`}
                    onClick={() => {
                      const next = currentPathRules.filter((_, i) => i !== idx);
                      handleElementParamsChange({
                        ...elemParams,
                        path_rules: next,
                        on_parse_error: elemParams?.on_parse_error ?? 'null',
                      });
                    }}
                    className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-700"
                  >
                    <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Regex mask inner generator */}
        {isElemRegex && (
          <div className="space-y-2" data-testid="array-map-nested-regex-rules">
            {(elemParams?.regex_rules ?? []).map((rule, idx) => (
              <div
                key={`elem-regex-${idx}`}
                className="space-y-1.5 rounded-md border border-slate-200 bg-white p-2"
              >
                <TextInput
                  aria-label={`Element regex pattern ${idx + 1}`}
                  disabled={!editable}
                  value={rule.pattern}
                  placeholder="([0-9]{3}-[0-9]{2}-[0-9]{4})"
                  onChange={(e) => {
                    const nextRules = (elemParams?.regex_rules ?? []).map((r, i) =>
                      i === idx ? { ...r, pattern: e.target.value } : r,
                    );
                    handleElementParamsChange({
                      ...elemParams,
                      regex_rules: nextRules,
                      replace_all: elemParams?.replace_all ?? true,
                      on_no_match: elemParams?.on_no_match ?? 'null',
                    });
                  }}
                  className="w-full rounded px-2 py-1 font-mono text-xs"
                />
              </div>
            ))}
          </div>
        )}

        {/* CSV mask inner generator */}
        {isElemCsv && (
          <div className="space-y-1.5" data-testid="array-map-nested-csv">
            <label className="block text-[11px] font-medium text-slate-600">
              Delimiter
              <TextInput
                disabled={!editable}
                value={elemParams?.delimiter ?? ','}
                onChange={(e) =>
                  handleElementParamsChange({
                    ...elemParams,
                    delimiter: e.target.value.slice(0, 1) || ',',
                    on_parse_error: elemParams?.on_parse_error ?? 'null',
                  })
                }
                className="mt-1 w-20 rounded-md bg-white px-2 py-1 font-mono text-xs"
              />
            </label>
          </div>
        )}

        {/* Key name for inner element action */}
        {elemSupportsKey && (
          <div className="space-y-1">
            <label
              htmlFor={elementKeyNameId}
              className="block text-[11px] font-medium text-slate-600"
            >
              Key name
            </label>
            {availableKeys.length > 0 ? (
              <Select
                id={elementKeyNameId}
                data-testid="array-map-element-key-name"
                value={elemKeyName}
                disabled={!editable}
                onChange={(e) => handleElementKeyChange(e.target.value)}
                className="w-full rounded-md bg-white px-2.5 py-1.5 font-mono text-xs"
              >
                <option value="">Workspace default key</option>
                {availableKeys.map((k) => (
                  <option key={k.name} value={k.name}>
                    {k.name}
                  </option>
                ))}
              </Select>
            ) : (
              <TextInput
                id={elementKeyNameId}
                data-testid="array-map-element-key-name"
                value={elemKeyName}
                disabled={!editable}
                placeholder="patient-token-key"
                onChange={(e) => handleElementKeyChange(e.target.value)}
                className="w-full rounded-md bg-white px-2.5 py-1.5 font-mono text-xs"
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function tryParseArrayElements(raw: string | null): unknown[] | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function formatElementChipLabel(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

export function ArrayMapPreviewList({
  samples,
  warnings,
}: {
  samples: readonly PreviewSamplePair[];
  warnings: readonly string[];
}) {
  return (
    <div className="space-y-2" data-testid="array-map-live-preview">
      {samples.slice(0, 3).map((pair, idx) => {
        const beforeElems = tryParseArrayElements(pair.input);
        const afterElems = tryParseArrayElements(pair.output);
        return (
          <div
            key={`array-sample-${idx}`}
            data-testid={`array-map-preview-row-${idx}`}
            className="rounded-lg border border-slate-200 bg-slate-50/70 px-2.5 py-2 space-y-1.5"
          >
            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
              Row {idx + 1}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {/* Before chips */}
              {beforeElems ? (
                beforeElems.length === 0 ? (
                  <span className="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[11px] text-slate-400">
                    []
                  </span>
                ) : (
                  beforeElems.map((el, eIdx) =>
                    el === null ? (
                      <span
                        key={`b-${eIdx}`}
                        className="rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] italic text-slate-500"
                      >
                        NULL
                      </span>
                    ) : (
                      <span
                        key={`b-${eIdx}`}
                        className="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[11px] text-slate-800"
                      >
                        {formatElementChipLabel(el)}
                      </span>
                    ),
                  )
                )
              ) : (
                <span className="font-mono text-[11px] text-slate-700">{pair.input}</span>
              )}

              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />

              {/* After chips */}
              {pair.output === null ? (
                <span className="rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] italic text-slate-500">
                  NULL
                </span>
              ) : afterElems ? (
                afterElems.length === 0 ? (
                  <span className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 font-mono text-[11px] text-emerald-700">
                    []
                  </span>
                ) : (
                  afterElems.map((el, eIdx) =>
                    el === null ? (
                      <span
                        key={`a-${eIdx}`}
                        className="rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] italic text-slate-500"
                      >
                        NULL
                      </span>
                    ) : (
                      <span
                        key={`a-${eIdx}`}
                        className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 font-mono text-[11px] text-emerald-900"
                      >
                        {formatElementChipLabel(el)}
                      </span>
                    ),
                  )
                )
              ) : (
                <span className="font-mono text-[11px] text-emerald-900">{pair.output}</span>
              )}
            </div>
          </div>
        );
      })}
      {warnings.length > 0 && (
        <section
          aria-label="Policy validation warnings"
          data-testid="transform-preset-preview-warnings"
          className="mt-2 space-y-1.5 rounded-md border border-amber-300 bg-amber-50 p-2.5 text-[11px] text-amber-900"
        >
          <div className="flex items-center gap-1.5 font-semibold text-amber-900">
            <TriangleExclamationPoint
              className="h-3.5 w-3.5 shrink-0 text-amber-700"
              aria-hidden="true"
            />
            <span>Policy validation warnings</span>
          </div>
          <ul className="list-disc space-y-1 pl-4 leading-relaxed">
            {warnings.map((warning, idx) => (
              <li key={`${idx}-${warning}`}>{warning}</li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
