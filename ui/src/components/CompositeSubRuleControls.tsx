import type { ReactNode } from 'react';
import { TriangleExclamationPoint } from 'lucide-react';
import type {
  ClassificationLabel,
  ColumnAction,
  ParseErrorFallback,
  PolicyEnvironment,
  SecretRef,
  TransformParams,
} from '../api/types';
import {
  actionRequiresKeyName,
  actionSupportsKeyName,
  COMPOSITE_LEAF_ACTIONS,
  formatParseErrorFallback,
  isCompositeLeafActionSupported,
  PARSE_ERROR_FALLBACKS,
  seedTransformParamsForAction,
  validateCompositeLeafRule,
  type PolicyColumnContext,
} from '../lib/transformParams';
import { Select } from './FormControls';
import { KeyReferenceField, LeafTransformParamsEditor } from './LeafTransformParamsEditor';
import type { PickerQueryStatus } from './PickerQueryState';

export interface LeafSubRuleShape {
  action: ColumnAction;
  key_name?: string | null;
  transform_params?: TransformParams | null;
}

/**
 * Pure helper that patches a composite leaf sub-rule (`PathRuleParam`, `CsvIndexRuleParam`,
 * `CsvDefaultRuleParam`, or `RegexCaptureGroupParam`): merges the partial patch, re-seeds
 * `transform_params` via `seedTransformParamsForAction` on action changes, and deletes
 * `key_name` whenever the resulting action/params combination does not support key references.
 */
export function patchLeafSubRule<T extends LeafSubRuleShape>(
  rule: T,
  patch: Partial<T>,
  context?: PolicyColumnContext,
): T {
  const merged: T = { ...rule, ...patch };
  if (patch.action && patch.action !== rule.action) {
    const seededSub = seedTransformParamsForAction(patch.action, merged.transform_params, context);
    merged.transform_params = seededSub ?? undefined;
  }
  if (!actionSupportsKeyName(merged.action, merged.transform_params)) {
    delete merged.key_name;
  }
  return merged;
}

/**
 * Pure generic list reorder helper that moves the item at `index` by `delta` (`-1` or `1`).
 * Returns a new array when the move is in bounds, or `null` when out of bounds.
 */
export function reorderListItem<T>(items: readonly T[], index: number, delta: -1 | 1): T[] | null {
  if (index < 0 || index >= items.length) return null;
  const target = index + delta;
  if (target < 0 || target >= items.length) return null;
  const next = [...items];
  const [moved] = next.splice(index, 1);
  if (moved === undefined) return null;
  next.splice(target, 0, moved);
  return next;
}

export interface CompositeLeafSubRuleControlsProps {
  action: ColumnAction;
  keyName: string | null | undefined;
  transformParams: TransformParams | null | undefined;
  classification: ClassificationLabel | null | undefined;
  allowedLowerEnvLeafActionSet: ReadonlySet<ColumnAction>;
  isLeafActionBlocked: boolean;
  blockedActionWarningId: string;
  blockedActionWarningTestId: string;
  tokenizationKeys: readonly SecretRef[];
  canReadKeys: boolean;
  keysQueryStatus?: PickerQueryStatus;
  editable: boolean;
  maxKeepLast: number;
  isLowerEnvPhiDirect: boolean;
  environment?: PolicyEnvironment;
  draftSourceKey: string;
  /**
   * Optional control placed in the first column of the two-column grid alongside `Leaf action`
   * (used by `csv_mask` for `Field index (0-based)`). When provided, `KeyReferenceField` renders
   * below the grid; when omitted, `Leaf action` and `KeyReferenceField` share the two-column grid.
   */
  leadingGridControl?: ReactNode;
  /**
   * Optional compact badge rendered inline to the left of the action `<Select>` (used by
   * `regex_mask` capture groups for `Group N`). When provided, `KeyReferenceField` renders below.
   */
  inlineLeadingBadge?: ReactNode;
  /** Optional `aria-label` for the action `<Select>` when rendered with `inlineLeadingBadge`. */
  actionAriaLabel?: string;
  onChange: (patch: Partial<LeafSubRuleShape>) => void;
}

export function CompositeLeafSubRuleControls({
  action,
  keyName,
  transformParams,
  classification,
  allowedLowerEnvLeafActionSet,
  isLeafActionBlocked,
  blockedActionWarningId,
  blockedActionWarningTestId,
  tokenizationKeys,
  canReadKeys,
  keysQueryStatus,
  editable,
  maxKeepLast,
  isLowerEnvPhiDirect,
  environment,
  draftSourceKey,
  leadingGridControl,
  inlineLeadingBadge,
  actionAriaLabel,
  onChange,
}: CompositeLeafSubRuleControlsProps) {
  const subParams = transformParams ?? null;
  const isUnsupportedCompositeAction = !isCompositeLeafActionSupported(action);
  const hasActionError = isUnsupportedCompositeAction || isLeafActionBlocked;
  const supportsKeyName = actionSupportsKeyName(action, subParams);
  const isKeyNameRequired = actionRequiresKeyName(action);
  const leafValidation = validateCompositeLeafRule(
    {
      action,
      key_name: keyName,
      transform_params: subParams,
    },
    {
      columnContext: {
        environment,
        classification,
      },
    },
  );
  const inlineLeafError =
    leafValidation.paramError ?? (!supportsKeyName ? leafValidation.keyError : null);

  const actionSelectElement = (
    <Select
      aria-label={inlineLeadingBadge ? (actionAriaLabel ?? 'Leaf action') : undefined}
      disabled={!editable}
      aria-invalid={hasActionError || undefined}
      aria-describedby={hasActionError ? blockedActionWarningId : undefined}
      value={action}
      onChange={(e) =>
        onChange({
          action: e.target.value as ColumnAction,
        })
      }
      className={
        inlineLeadingBadge
          ? 'min-w-0 flex-1 rounded-md bg-white px-2 py-1 text-xs'
          : 'mt-1 w-full rounded-md bg-white px-2 py-1.5 text-xs'
      }
    >
      {isUnsupportedCompositeAction && (
        <option value={action} disabled>
          {action} (not supported in composite rules)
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
  );

  const leafActionSelect = (
    <label className="block text-[11px] font-medium text-slate-700">
      Leaf action
      {actionSelectElement}
    </label>
  );

  const keyReferenceField = supportsKeyName ? (
    <KeyReferenceField
      label="Key reference"
      emptyOptionLabel={isKeyNameRequired ? 'Select key…' : 'Default preview key'}
      placeholder="patient-key"
      value={keyName}
      tokenizationKeys={tokenizationKeys}
      canReadKeys={canReadKeys}
      keysQueryStatus={keysQueryStatus}
      editable={editable}
      required={isKeyNameRequired}
      error={editable ? leafValidation.keyError : null}
      compact
      showUnregisteredBadge
      onChange={(nextKey) =>
        onChange({
          key_name: nextKey?.trim() || undefined,
        })
      }
    />
  ) : null;

  const blockedWarningBanner = isUnsupportedCompositeAction ? (
    <p
      id={blockedActionWarningId}
      role="alert"
      data-testid={blockedActionWarningTestId}
      className="flex items-start gap-1.5 rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-900"
    >
      <TriangleExclamationPoint
        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600"
        aria-hidden="true"
      />
      <span>
        Leaf action <span className="font-mono">{action}</span> is not supported inside composite
        transforms. Choose a supported composite leaf action before saving.
      </span>
    </p>
  ) : isLeafActionBlocked ? (
    <p
      id={blockedActionWarningId}
      role="alert"
      data-testid={blockedActionWarningTestId}
      className="flex items-start gap-1.5 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900"
    >
      <TriangleExclamationPoint
        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600"
        aria-hidden="true"
      />
      <span>
        Leaf action <span className="font-mono">{action}</span> is blocked in{' '}
        <span className="font-mono">lower-env</span> for{' '}
        <span className="font-mono">{classification}</span> columns. Choose an allowed action before
        saving.
      </span>
    </p>
  ) : null;

  return (
    <>
      {inlineLeadingBadge ? (
        <>
          <div className="flex items-center gap-2">
            {inlineLeadingBadge}
            {actionSelectElement}
          </div>
          {blockedWarningBanner}
          {keyReferenceField}
        </>
      ) : leadingGridControl ? (
        <>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {leadingGridControl}
            {leafActionSelect}
          </div>
          {keyReferenceField}
          {blockedWarningBanner}
        </>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {leafActionSelect}
            {keyReferenceField}
          </div>
          {blockedWarningBanner}
        </>
      )}

      <LeafTransformParamsEditor
        action={action}
        params={subParams}
        editable={editable}
        maxKeepLast={maxKeepLast}
        isLowerEnvPhiDirect={isLowerEnvPhiDirect}
        environment={environment}
        draftSourceKey={draftSourceKey}
        compact
        onChange={(nextSubParams) =>
          onChange({
            transform_params: nextSubParams ?? undefined,
          })
        }
      />

      {editable && inlineLeafError && (
        <p
          role="alert"
          data-testid="composite-leaf-param-error"
          className="flex items-start gap-1.5 rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-900"
        >
          <TriangleExclamationPoint
            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600"
            aria-hidden="true"
          />
          <span>{inlineLeafError}</span>
        </p>
      )}
    </>
  );
}

export interface ParseErrorFallbackFieldProps {
  value: ParseErrorFallback;
  editable: boolean;
  isLowerEnvSensitive: boolean;
  isLowerEnvSecret: boolean;
  testId: string;
  onChange: (nextFallback: ParseErrorFallback) => void;
}

export function ParseErrorFallbackField({
  value,
  editable,
  isLowerEnvSensitive,
  isLowerEnvSecret,
  testId,
  onChange,
}: ParseErrorFallbackFieldProps) {
  return (
    <div className="space-y-1.5 border-t border-slate-200 pt-3">
      <label className="block text-xs font-medium text-slate-700">
        Parse error fallback
        <Select
          data-testid={testId}
          disabled={!editable}
          value={value}
          onChange={(e) => onChange(e.target.value as ParseErrorFallback)}
          className="mt-1 w-full rounded-md px-2.5 py-1.5 text-xs"
        >
          {PARSE_ERROR_FALLBACKS.map((fb) => {
            const disabledOption =
              (isLowerEnvSensitive && fb === 'keep') || (isLowerEnvSecret && fb === 'redact');
            return (
              <option key={fb} value={fb} disabled={disabledOption}>
                {formatParseErrorFallback(fb)}
                {disabledOption ? ' (blocked in lower-env)' : ''}
              </option>
            );
          })}
        </Select>
      </label>
      {isLowerEnvSensitive && (
        <p className="text-[11px] text-slate-500">
          In <span className="font-mono">lower-env</span>,{' '}
          {isLowerEnvSecret
            ? 'raw passthrough and redaction on parse errors are blocked for secret columns.'
            : 'raw passthrough on parse errors is blocked for sensitive columns.'}
        </p>
      )}
    </div>
  );
}
